import { createHash, randomBytes } from "node:crypto";
import { keysOf, sameKept } from "./agent-call-logs";
import * as calls from "./agent-calls";
import { agentWallets } from "./agent-money-subject";
import { forget, inProgress, otherArguments, sameKeys, unknown } from "./agent-kept-keys";
import { atOnce, type Bench, type Subject } from "./bench";
import { accounts, id as idOf, insert } from "./callers";
import { strike } from "./collections-failures";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { bank, refusal, whole, words } from "./settlement-preview";
import * as payouts from "./settlement-payout-request";
import { namesAsked, payouts as made } from "./settlement-payout-request-races";
import * as setup from "./settlement-setup";
import { says } from "./settlement-setup-races";
import { plenty, stripeOf } from "./settlement-stripe";
import { keys, page as listed, type Reply } from "./stripe";
import { ago, hour } from "./times";
import { deaths } from "./writes";

type Row = Readonly<Record<string, unknown>>;

/** What a seller's agent has Stripe do. */
export const agentsAtStripe: Subject = {
  ...agentWallets,
  grants: {
    ...agentWallets.grants,
    settlement: [...(agentWallets.grants.settlement ?? []), ...(payouts.settlementPaysOut.grants.settlement ?? [])],
    identity: [...(agentWallets.grants.identity ?? []), ...(setup.settlementSetsUp.grants.identity ?? [])],
  },
  asksStripe: true,
};

const pay = "settlement.request-payout";
const look = "settlement.refresh-readiness";
const open = "settlement.create-payout-onboarding-link";
/** What a seller agrees to, in the words of each. */
const sentences = {
  [pay]: "Request Payout.",
  [look]: "Refresh Payout Readiness.",
  [open]: "Create Payout Onboarding Link.",
} as const;
type Tool = keyof typeof sentences;
const tools = Object.keys(sentences) as readonly Tool[];
/** They may not, though who they act for may. They are told which scope would let them. */
const lacking: readonly string[] = [
  "agent",
  "agent of payouts only",
  "agent of the catalog only",
  "agent that sells",
  "agent that sells for one whose email is not verified",
];
const doors = ["front", "back"] as const;
const internal = "Internal server error.";
const { account, reference } = setup;
const page = "https://connect.stripe.example/setup/e/acct_parity_1/a-page-of-their-own";
const pages = { returnUrl: "https://shop.example/done", refreshUrl: "https://shop.example/again" } as const;

/** What an agent hears of a setup that Stripe refused, and of one that it may have done. */
const untold = "Payout setup isn't available right now. Try again later, and contact support if it keeps happening.";
const unconfirmed = `An outside provider didn't confirm this request. ${unknown}`;
/** Without an answer the TypeScript API tells the first and keeps it, and the native host tells the second. */
const isUnheard = ({ status }: Reply) => status === undefined;

let named = 0;
const key = () => `stripe key ${(named += 1)}`;
const own: Readonly<Record<Tool, Row>> = { [pay]: { amount: "10.00" }, [look]: {}, [open]: pages };
const given = (tool: Tool, change: Row): Row => ({
  accountId: account,
  reason: "The seller asked for it.",
  idempotencyKey: key(),
  confirmed: true,
  confirmationText: sentences[tool],
  ...own[tool],
  ...change,
});
const sellers = ({ fixture }: Bench) => fixture.callers[setup.seller].headers;
const asks = (bench: Bench, tool: Tool, change: Row = {}) => calls.call(tool, given(tool, change), sellers(bench));
type Told = Readonly<{ result?: Readonly<{ structuredContent?: Readonly<{ id?: string; status?: string }> }> }>;
const said = (answer: Answer) => answer.json<Told>().result?.structuredContent;
const wrong = (answer: Answer) => calls.wrong({ native: answer, typescript: answer });

/** Stripe's page for the form, which is its own secret. */
const linked = (change: Row = {}): Reply => ({
  body: { object: "account_link", url: page, expires_at: 1_798_761_600, created: 1_798_761_300, ...change },
});

/** What the account's page was asked for under, which is made of the caller's key. */
const askedUnder = (bench: Bench, side: Side) => {
  const asked = stripeOf(bench).asked()[side];
  const { headers } = asked.find(({ path }) => path.startsWith("/v1/account_links")) ?? { headers: [] };
  return /:hosted-setup:([0-9a-f]{64})$/u.exec(
    headers.find((header) => header.startsWith("idempotency-key: ")) ?? "",
  )?.[1];
};

/** Both sides say the same, have asked Stripe for the same, once for every reply, and have stored the same. */
async function does(
  bench: Bench,
  name: string,
  ask: ReturnType<typeof asks>,
  replies: readonly Reply[],
  wanted: string | null | undefined,
  stored: () => Promise<unknown>,
  door: (typeof doors)[number] = "front",
  /** What Stripe was asked for a page under before, where this asks for another one with the same key. */
  before?: Set<string>,
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await setup.align(bench);
  stripe.answers(replies);
  const answers = await calls.same(compare, name, 200, ask, { door });
  if (before) {
    const [typescript, native] = [askedUnder(bench, "typescript"), askedUnder(bench, "native")];
    const isNew = [typescript, native].every((one) => one !== undefined && !before.has(one));
    compare.note(name, isNew && typescript !== native ? null : `asked under ${typescript} and ${native}`);
    if (typescript && native) {
      before.add(typescript).add(native);
      // Each side made its own, of a name nobody else is told.
      compare.twins.pair(typescript, native);
    }
  }
  compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
  compare.note(name, answers.native.text.includes(words) ? "tells what Stripe said" : null);
  if (wanted !== undefined) calls.expected(bench, name, answers, wanted);
  await stored();
  return answers;
}

/** Who may have Stripe asked for something. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  const stripe = stripeOf(bench);
  stripe.answers([], refusal(401));
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const tool of tools)
      for (const accountId of [accounts.owner, account]) {
        const its = `${tool} of ${accountId} for ${name}`;
        const answers = await calls.same(
          compare,
          its,
          may === null || lacking.includes(name) ? 401 : 200,
          calls.call(tool, given(tool, { accountId }), headers),
        );
        if (may === null) calls.expected(bench, its, answers, calls.nobody);
        else compare.note(its, calls.wrong(answers) === null ? "was done" : null);
      }
  compare.note("every caller", stripe.difference(undefined, { twins: compare.twins }));
  compare.note("Stripe at all", stripe.asked().native.length > 0 ? null : "was not asked");
  await sameKept(bench, "what was kept of every caller", 50);
  await sameKeys(bench, "the keys of every caller", 6);
}

/** What does not fit is refused in words before Stripe is asked, and changes nothing. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  await payouts.has(bench);
  await setup.align(bench);
  const before = await setup.stored(bench);
  stripeOf(bench).answers([]);
  const noPage = (name: string) => `${name} must be an absolute HTTPS URL.`;
  const oddKey = "The idempotency key can use only letters without accents, digits, spaces and common punctuation.";
  for (const [tool, change, words] of [
    [pay, { dryRun: true, amount: "" }, "dryRun is not supported for settlement payout MCP writes yet."],
    [pay, { amount: "" }, "amount is required."],
    [pay, { amount: " \ufeff" }, "amount is required."],
    ...["0", "-1", "1e3", "abc", "10.001", "4.99", "10000.01"].map((amount) => [pay, { amount }, undefined] as const),
    ...([look, open] as const).map(
      (tool) =>
        [
          tool,
          { dryRun: true, ...(tool === open && { returnUrl: "" }) },
          "dryRun is not supported for settlement payout setup MCP writes yet.",
        ] as const,
    ),
    [open, { returnUrl: " ", refreshUrl: "" }, "returnUrl is required."],
    [open, { refreshUrl: "" }, "refreshUrl is required."],
    [open, { returnUrl: "http://shop.example/", refreshUrl: "nowhere" }, noPage("returnUrl")],
    ...["nowhere", "/done", "https://", "https://a b/", "javascript:alert(1)", "//shop.example/"].map(
      (refreshUrl) => [open, { refreshUrl }, noPage("refreshUrl")] as const,
    ),
    [open, { refreshUrl: "nowhere", idempotencyKey: "cl\u00e9 1" }, oddKey],
    [open, { idempotencyKey: "cl\u00e9 2" }, oddKey],
    [open, { idempotencyKey: "\u{1f409}" }, oddKey],
  ] as const satisfies readonly (readonly [Tool, Row, string | undefined])[]) {
    const its = `${tool} given ${JSON.stringify(change)}`;
    const answers = await calls.same(compare, its, 200, asks(bench, tool, change));
    if (words !== undefined) calls.expected(bench, its, answers, words);
    else compare.note(its, calls.wrong(answers) === null ? "was done" : null);
  }
  for (const [tool, change] of [
    ...tools.flatMap(
      (tool) =>
        [
          [tool, { accountId: undefined }],
          [tool, { idempotencyKey: undefined }],
          [tool, { idempotencyKey: "k".repeat(201) }],
          [tool, { idempotencyKey: "a\u0000b" }],
          [tool, { confirmationText: "Yes." }],
          [tool, { confirmed: false }],
          [tool, { reason: undefined }],
          [tool, { dryRun: "true" }],
          [tool, { more: 1 }],
        ] as const,
    ),
    [pay, { amount: 10 }],
    [pay, { amount: undefined }],
    [open, { returnUrl: undefined }],
    [open, { contactEmail: 5 }],
    [look, { providerReference: null }],
  ] as const satisfies readonly (readonly [Tool, Row])[]) {
    const its = `${tool} given ${JSON.stringify({ was: Object.keys(change), ...change }).slice(0, 90)}`;
    const answers = await calls.same(compare, its, 200, asks(bench, tool, change));
    compare.note(its, calls.wrong(answers) === null ? "was done" : null);
  }
  compare.note("what misfits asked", stripeOf(bench).difference(0));
  compare.note("what misfits stored", (await setup.stored(bench)) === before ? null : "something");
  await payouts.same(bench, "after misfits", undefined);
  await sameKept(bench, "what was kept of misfits", 40);
  await sameKeys(bench, "the keys of misfits", 15);
}

/** A payout, by the rules of the route for it. */
export async function paid(bench: Bench) {
  const { compare } = bench;
  const pays = async (
    name: string,
    replies: readonly Reply[],
    wanted: string | null | undefined,
    change: Row = {},
    status = "in-transit",
  ) => {
    const ask = asks(bench, pay, change);
    const answers = await does(bench, name, ask, replies, wanted, () => payouts.same(bench, name));
    if (wanted === null) {
      const is = said(answers.native)?.status;
      compare.note(name, is === status ? null : `is ${is}, not ${status}`);
    }
    return { ask, id: said(answers.native)?.id };
  };
  const { allWell, transferred, kept } = payouts;

  await payouts.has(bench);
  const one = { idempotencyKey: "one payout" };
  const { ask, id } = await pays("a payout", allWell, null, one);
  for (const door of doors) {
    const its = `the same payout, by ${door}`;
    const again = await does(bench, its, ask, [], null, () => payouts.same(bench, its), door);
    compare.note(its, said(again.native)?.id === id ? null : "is another");
  }
  await pays("another amount under its key", [], otherArguments, { ...one, amount: "10.01" });
  await pays("the same under another key", allWell, null);
  await pays("less, with space", allWell, null, { amount: " 5 ", reason: " \u201cFor rent\u201d \u{1f409} " });

  // The route and the tool have one set of keys.
  await payouts.has(bench);
  for (const amount of ["10.00", "10.01"]) {
    const headers = { ...sellers(bench), "idempotency-key": `both, ${amount}` };
    const its = `${amount} under a key of the route`;
    stripeOf(bench).answers(allWell);
    const route = { path: "/api/settlement/payouts", method: "POST", headers, body: { amount: "10.00" } };
    const { native } = await compare.same(`${its}, by the route`, 201, route);
    const ask = asks(bench, pay, { amount, idempotencyKey: headers["idempotency-key"] });
    const isSame = amount === "10.00";
    const answers = await does(bench, its, ask, [], isSame ? null : undefined, () => payouts.same(bench, its));
    const [is, was] = [said(answers.native)?.id, native.json<{ id: string }>().id];
    compare.note(its, is === (isSame ? was : undefined) ? null : `is ${is}`);
  }

  // How the payout account is, which is asked first.
  const now = payouts.look;
  for (const [name, known, replies] of [
    ["a setup that is not finished", { readiness: { status: "pending" } }, []],
    ["no account at Stripe", { readiness: { provider_reference: null } }, []],
    ["another bank account since an hour", { readiness: { payout_destination_changed_at: ago(hour) } }, []],
    ["less than is asked for", { wallet: { available_balance_amount: "9.99" } }, [now]],
    ["collections", { wallet: { negative_balance_status: "collections" } }, [now]],
  ] as const) {
    await payouts.has(bench, known);
    const { native } = await does(bench, name, asks(bench, pay), replies, undefined, () => payouts.same(bench, name));
    compare.note(name, wrong(native) === null ? "was done" : null);
  }
  for (const [name, replies] of [
    ["too little at Stripe", [now, { body: { object: "balance", available: [{ amount: 971, currency: "usd" }] } }]],
    ["a balance that fails", [now, refusal(500)]],
  ] as const satisfies readonly (readonly [string, readonly Reply[]])[]) {
    await payouts.has(bench);
    const kept = { idempotencyKey: `key of ${name}` };
    const { ask } = await pays(name, replies, undefined, kept);
    // Whatever the first one was told stands.
    await does(bench, `${name}, again`, ask, [], undefined, () => payouts.same(bench, `${name}, again`));
  }

  // It may pass by itself. But the first answer stands under its key, so another one is needed.
  const unchecked =
    "We can't check where your payouts go right now, so we didn't start this one. Try again in a few minutes, and " +
    "contact support if it keeps happening. Use a new idempotencyKey: this one repeats this answer.";
  for (const [name, reply] of [
    ["an account that is not told of", refusal(500)],
    ["a list that breaks off", { ...now, banks: [listed([], true)] }],
  ] as const satisfies readonly (readonly [string, Reply])[]) {
    await payouts.has(bench);
    const { ask } = await pays(name, [reply], unchecked);
    await does(bench, `${name}, again`, ask, [], unchecked, () => payouts.same(bench, `${name}, again`));
    await pays(`${name}, under another key`, allWell, null);
  }

  const no = refusal(400, "payouts_not_allowed");
  const back: Reply = { body: { id: "tr_parity_1", object: "transfer", amount: 972, amount_reversed: 0 } };
  const returned: Reply = { body: { id: "trr_parity_1", object: "transfer_reversal" } };
  for (const [name, replies, status] of [
    ["a transfer that fails", [now, plenty, refusal(500)], "requested"],
    ["a transfer nobody hears of", [now, plenty, { ends: "unsaid" }], "requested"],
    ["a transfer that may not be", [now, plenty, no], "failed"],
    ["a payout that fails", [now, plenty, transferred, kept, refusal(500)], "requested"],
    ["a payout nobody hears of", [now, plenty, transferred, kept, { ends: "unsaid" }], "requested"],
    ["a payout that may not be", [now, plenty, transferred, kept, no, back, returned], "failed"],
  ] as const satisfies readonly (readonly [string, readonly Reply[], string])[]) {
    await payouts.has(bench);
    const { ask } = await pays(name, replies, null, {}, status);
    await does(bench, `${name}, again`, ask, [], null, () => payouts.same(bench, `${name}, again`));
  }
  // As long as a call may be, and with what is stored beside it longer than an event may be.
  await payouts.has(bench);
  const { body } = asks(bench, pay, { reason: "" });
  const reason = "n".repeat(64 * 1_024 - Buffer.byteLength(JSON.stringify(body)) - 4);
  const untaken = "Your payout wasn't requested, and nothing was taken from your balance. Try again.";
  await pays("too long a reason", [now, plenty], untaken, { reason });
  await payouts.has(bench);
  await pays("a reason with a zero", [now, plenty], untaken, { reason: "a\u0000b" });

  // An agent that was granted it, for the same seller.
  await payouts.has(bench);
  const secret = `ucp_at_${randomBytes(24).toString("base64url")}`;
  for (const side of sides)
    await insert(bench.databases.on(side, "identity"), "identity_linked_platform_authorizations", {
      authorization_id: idOf("upa", 70),
      platform_profile_url: "https://agent.example.test/profile",
      client_id: "parity-seller",
      user_id: idOf("usr", 4),
      account_id: account,
      scopes: ["payouts:request"],
      status: "active",
      access_token_hash: createHash("sha256").update(secret).digest("hex"),
      access_token_expires_at: new Date(Date.now() + hour).toISOString(),
      granted_at: "2026-12-01T00:00:00.000Z",
    });
  for (const [name, tool, replies] of [
    ["a payout by an agent", pay, allWell],
    ["a look by an agent", look, [setup.is("v1")]],
  ] as const) {
    const ask = calls.call(tool, given(tool, {}), { authorization: `Bearer ${secret}` });
    await does(bench, name, ask, replies, null, () => payouts.same(bench, name, undefined));
  }

  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, secret, reference, "For rent"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
  await sameKept(bench, "what was kept of payouts", 25);
  await sameKeys(bench, "the keys of payouts", 15);
}

/** What is told of a status of Stripe's, and when the same is asked again at once. */
const afterwards = [
  [400, untold, untold],
  [429, untold, untold],
  [408, unconfirmed, inProgress],
  [409, unconfirmed, inProgress],
  [500, unconfirmed, inProgress],
] as const;

/** A payout account that is looked at again, and made for whoever has none. */
export async function looked(bench: Bench) {
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const theirs = setup.is(api);
    const first = [setup.none, setup.made, theirs, setup.kept];
    const looks = async (
      name: string,
      page: Row | null,
      replies: readonly Reply[],
      events: number,
      wanted: string | null | undefined,
      change: Row = {},
    ) => {
      await setup.has(bench, page);
      const its = `${api}: ${name}`;
      return does(bench, its, asks(bench, look, change), replies, wanted, () => setup.same(bench, its, events, 0));
    };
    await looks("no account", null, first, 1, null);
    await looks("an account", {}, [theirs], 1, null);
    await looks("an account by its name", {}, [theirs], 1, null, { providerReference: ` ${reference} ` });
    await looks("an account by no name", {}, [theirs], 1, null, { providerReference: "" });
    await looks("an account by another name", {}, [], 0, undefined, { providerReference: "acct_else" });
    await looks("no account, and one is named", null, first, 1, null, { providerReference: "acct_else" });
    await looks("one that is not finished", {}, [setup.is(api, { payouts_enabled: false })], 1, null);
    const others = { metadata: { chase_sets_account_id: accounts.owner } };
    await looks("somebody else's", {}, [setup.is(api, others)], 0, undefined);
    await looks(
      "a first one that is somebody else's",
      null,
      [...first.slice(0, 2), setup.is(api, others), setup.kept],
      0,
      undefined,
    );
    for (const [name, reply] of setup.instead.filter(([, reply]) => !isUnheard(reply)))
      await looks(`${name} to a look`, {}, [reply], 0, undefined);
    for (const [status, wanted, later] of afterwards) {
      const its = `${status} to a look`;
      const change = { idempotencyKey: `${api}: ${its}` };
      await looks(its, {}, [refusal(status)], 0, wanted, change);
      await looks(`${its}, again`, {}, [], 0, later, change);
    }

    if (api === "v2") {
      const its = "a list that breaks off to a look";
      const change = { idempotencyKey: `${api}: ${its}` };
      await looks(its, {}, [{ ...theirs, banks: [listed([], true)] }], 0, unconfirmed, change);
      await looks(`${its}, again`, {}, [], 0, inProgress, change);
    }

    const moved = `${api}: another bank account`;
    await setup.has(bench, setup.before, setup.before);
    const nameless = setup.is(api, { ...setup.elsewhere, email: null });
    const reached = asks(bench, look, { contactEmail: " seller@example.test " });
    await does(bench, moved, reached, [nameless], null, () => setup.same(bench, moved, 2, 2));
  }
  await sameKept(bench, "what was kept of looks", 35);
  await sameKeys(bench, "the keys of looks", 30);
}

/** Stripe's own page for a payout account. */
export async function opened(bench: Bench) {
  const { compare } = bench;
  const link = linked();
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const theirs = setup.is(api);
    const first = [setup.none, setup.made, theirs, setup.kept];
    const opens = async (
      name: string,
      page: Row | null,
      replies: readonly Reply[],
      events: number,
      wanted: string | null | undefined,
      change: Row = {},
    ) => {
      await setup.has(bench, page);
      const its = `${api}: ${name}`;
      const ask = asks(bench, open, change);
      const answers = await does(bench, its, ask, replies, wanted, () => setup.same(bench, its, events, 0));
      if (wanted === undefined) compare.note(its, wrong(answers.native) === null ? "was opened" : null);
      return ask;
    };
    const ask = await opens("a first account", null, [...first, theirs, link], 2, null);
    // A page opens once. So each repeat has another one opened, and records again how the setup is.
    const under = new Set([askedUnder(bench, "native") ?? "nothing"]);
    let events = 2;
    // The host behind the native one keeps its accounts as in v2, whatever the others do.
    for (const door of api === "v2" ? doors : (["front"] as const)) {
      const again = `${api}: the same page again, by ${door}`;
      events += 2;
      const stored = () => setup.same(bench, again, events, 0);
      await does(bench, again, ask, [theirs, theirs, link], null, stored, door, under);
    }
    const lost = `${api}: the same page again, which fails`;
    const recordedOnce = () => setup.same(bench, lost, events + 1, 0);
    await does(bench, lost, ask, [theirs, theirs, refusal(500)], undefined, recordedOnce, "front", under);
    const after = `${api}: the same page after that`;
    const recordedAll = () => setup.same(bench, after, events + 3, 0);
    await does(bench, after, ask, [theirs, theirs, link], null, recordedAll, "front", under);
    await opens("an account", {}, [theirs, theirs, link], 2, null);
    await opens(
      "an account by an odd name",
      { provider_reference: ` ${setup.oddName} ` },
      [setup.is(api, { id: setup.oddName }), setup.is(api, { id: setup.oddName }), link],
      2,
      null,
    );
    const reached = { contactEmail: " seller@example.test " };
    const unnamed = setup.is(api, { email: null });
    const written = await opens("a page and an address", {}, [unnamed, theirs, theirs, link], 2, null, reached);
    // By now they may be reached elsewhere, which stays as it is.
    const silent = `${api}: a page and an address again`;
    const twice = () => setup.same(bench, silent, 4, 0);
    await does(bench, silent, written, [unnamed, unnamed, link], null, twice, "front", new Set());
    await opens(
      "a first page and an address",
      null,
      [setup.none, setup.made, unnamed, setup.kept, theirs, theirs, link],
      2,
      null,
      reached,
    );
    await opens("a page and no address", {}, [theirs, theirs, link], 2, null, { contactEmail: " " });

    const others = setup.is(api, { metadata: { chase_sets_account_id: accounts.owner } });
    const another = setup.is(api, { id: "acct_parity_2" });
    const refused = await opens("somebody else's", {}, [others], 0, undefined);
    const still = `${api}: somebody else's, again`;
    await does(bench, still, refused, [], undefined, () => setup.same(bench, still, 0, 0));
    await opens("somebody else's at the second look", {}, [theirs, others], 1, undefined);
    await opens("another account at the second look", {}, [theirs, another, link], 2, null);
    const nobodys = setup.is(api, { id: "acct_parity_2", metadata: null });
    await opens("another account of nobody at the second look", {}, [theirs, nobodys, link], 1, undefined);

    const all = [...first, theirs, link];
    for (const [at, what] of [
      "the list",
      "the account",
      "a look",
      "how it pays out",
      "another look",
      "the page",
    ].entries())
      for (const [name, reply, isDone] of setup.instead) {
        // What it answers when it is told how to pay out does not matter.
        if (isUnheard(reply) && !(isDone && at === 3)) continue;
        const goesOn = isDone && at === 3;
        const replies = [...all.slice(0, at), reply, ...(goesOn ? all.slice(at + 1) : [])];
        await opens(`${name} to ${what}`, null, replies, goesOn ? 2 : at < 4 ? 0 : 1, goesOn ? null : undefined);
      }
    for (const [status, wanted, later] of afterwards) {
      const its = `${status} to the page`;
      const ask = await opens(its, {}, [theirs, theirs, refusal(status)], 1, wanted);
      await does(bench, `${api}: ${its}, again`, ask, [], later, () => setup.same(bench, its, 1, 0));
    }
    for (const [name, reply, isDone] of setup.instead) {
      if (isUnheard(reply) && !isDone) continue;
      const after = isDone ? [theirs, link] : [];
      await opens(
        `${name} to an address`,
        {},
        [unnamed, reply, ...after],
        isDone ? 2 : 1,
        isDone ? null : undefined,
        reached,
      );
    }
  }

  const theirs = setup.is("v1");
  const opens = async (name: string, change: Row, wanted: string | null | undefined, args: Row = {}) => {
    await setup.has(bench, {});
    const ask = asks(bench, open, args);
    const events = wanted === null ? 2 : 1;
    await does(bench, name, ask, [theirs, theirs, linked(change)], wanted, () => setup.same(bench, name, events, 0));
  };
  await opens("one with space", { url: ` ${page} ` }, null);
  await opens("no end", { expires_at: null }, null);
  await opens("an end as text", { expires_at: "1798761600" }, null);
  for (const returnUrl of [
    "HTTPS://Shop.Example",
    " https://shop.example:443/a b/../c?x=\u00e9&y=%20#z'<> ",
    "https://\u00e9.example/\u{1f409}",
    "https:shop.example\\done",
    "https://somebody:else@shop.example:8443/",
    "https://0x7f.1/",
  ])
    await opens(`on to ${returnUrl}`, {}, null, { returnUrl, refreshUrl: `${returnUrl.trim()}?again` });

  const moved = "a page, and another bank account";
  await setup.has(bench, {}, setup.before);
  const elsewhere = setup.is("v1", { external_accounts: { data: [{ ...bank, last4: "1" }] } });
  await does(bench, moved, asks(bench, open), [elsewhere, elsewhere, link], null, () => setup.same(bench, moved, 3, 2));
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [
      words,
      keys.secret,
      page,
      reference,
      setup.oddName,
      "seller@example.test",
      "shop.example/done",
    ])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
  await sameKept(bench, "what was kept of pages", 100);
  await sameKeys(bench, "the keys of pages", 80);
}

/** Where nobody can tell what Stripe did. From here on the two sides say and keep their own, and store the same. */
export async function unheard(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const tells = async (
    name: string,
    tool: Tool,
    page: Row | null,
    replies: readonly Reply[],
    events: number,
    change = {},
  ) => {
    await setup.has(bench, page);
    await setup.align(bench);
    const ask = asks(bench, tool, change);
    for (const [its, says, native] of [
      [name, replies, unconfirmed],
      [`${name}, again`, [], inProgress],
    ] as const) {
      stripe.answers(says);
      for (const [side, wanted] of [
        ["typescript", untold],
        ["native", native],
      ] as const) {
        const answer = await compare.alone(its, side, ask, "front", 200);
        calls.expected(bench, `${its}, ${side}`, { native: answer, typescript: answer }, wanted);
      }
      compare.note(its, stripe.difference(says.length, { twins: compare.twins }));
      await setup.same(bench, its, events, 0);
    }
  };
  const reached = { contactEmail: " seller@example.test " };
  const silent = setup.instead.filter(([, reply]) => isUnheard(reply));
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const theirs = setup.is(api);
    const all = [setup.none, setup.made, theirs, setup.kept, theirs, linked()];
    for (const [name, reply, isDone] of silent) {
      await tells(`${api}: ${name} to a look`, look, {}, [reply], 0);
      for (const [at, what] of [
        "the list",
        "the account",
        "a look",
        "how it pays out",
        "another look",
        "the page",
      ].entries())
        if (!(isDone && at === 3))
          await tells(`${api}: ${name} to ${what}`, open, null, [...all.slice(0, at), reply], at < 4 ? 0 : 1);
      if (!isDone)
        await tells(`${api}: ${name} to an address`, open, {}, [setup.is(api, { email: null }), reply], 1, reached);
    }
    for (const [name, change] of [
      ["no address of a page", { url: undefined }],
      ["an empty one", { url: "  " }],
      ["an end that is too far away", { expires_at: 1e17 }],
    ] as const)
      await tells(`${api}: ${name}`, open, {}, [theirs, theirs, linked(change)], 1);
  }
  await forget(bench);
}

/** One key has Stripe do something once, however many ask at once and whoever dies. The two sides differ from here on. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const stripe = stripeOf(bench);
  const reply = (path: string): Reply => {
    if (path.startsWith("/v1/account_links")) return linked();
    if (path.startsWith("/v1/balance_settings")) return payouts.kept;
    if (path.startsWith("/v1/balance")) return plenty;
    if (path.startsWith("/v1/transfers")) return payouts.transferred;
    return path.startsWith("/v1/payouts") ? payouts.paying : says(path);
  };
  /** The same for a payout, before which the account of its own seller is looked at. */
  const toPay = (path: string) => (path.startsWith("/v2/core/accounts/") ? payouts.look : reply(path));
  const crowd = (name: string, ask: () => ReturnType<typeof asks>) =>
    atOnce(bench, name, [200], Array.from({ length: 6 }, ask));
  const odd = (answers: readonly Answer[]) =>
    answers.map(wrong).filter((told) => told !== null && told !== inProgress && told !== calls.busy);

  await payouts.has(bench);
  stripe.answers([], toPay);
  const one = asks(bench, pay);
  const alike = await crowd("one key", () => one);
  compare.note("what else is told of one key", odd(alike).join() || null);
  compare.note("one key", (await made(bench, "native")).length === 1 ? null : "is not one payout");
  const names = namesAsked(bench);
  compare.note("one key", names.length === 3 && new Set(names).size === 3 ? null : `asked for ${names.join()}`);

  // The page of the wallet has enough for each of them, and the wallet for five.
  await payouts.has(bench);
  stripe.answers([], toPay);
  const many = await crowd("many keys", () => asks(bench, pay, { amount: "100.00" }));
  const ran = many.filter((answer) => wrong(answer) !== calls.busy).length;
  compare.note("many keys", ran >= 2 ? null : `ran ${ran} at once`);
  const sent = namesAsked(bench).filter((name) => name.endsWith(":transfer"));
  compare.note("many keys", sent.length > 0 && sent.length <= 5 ? null : `${sent.length} were sent`);
  compare.note("many keys", new Set(sent).size === sent.length ? null : "sent one of them twice");

  await setup.has(bench, {});
  stripe.answers([], reply);
  const single = asks(bench, open);
  const pagesOf = () => stripe.asked().native.filter(({ path }) => path.startsWith("/v1/account_links"));
  const shown = await crowd("one page", () => single);
  compare.note("what else is told of one page", odd(shown).join() || null);
  // Whoever comes when the first one is done has another page opened.
  const [times, given] = [pagesOf().length, shown.filter((answer) => wrong(answer) === null).length];
  compare.note("one page", times > 0 && times === given ? null : `was opened ${times} times for ${given}`);
  const headers = pagesOf().map((asked) => asked.headers.find((header) => header.startsWith("idempotency-key: ")));
  compare.note("one page", new Set(headers).size === times ? null : "was asked for twice under one key");

  const sight = "settlement.payout-readiness.recorded";
  for (const [tool, kind] of [
    [pay, "settlement.payout.requested"],
    [look, sight],
    [open, sight],
  ] as const)
    for (const [death, write, isStored] of deaths(kind)) {
      const name = `${tool} that dies at ${death}`;
      await payouts.has(bench);
      if (tool !== pay) await setup.has(bench, {});
      stripe.answers([], tool === pay ? toPay : reply);
      const ask = calls.from(asks(bench, tool), (named += 1));
      await strike(bench, "settlement", name, ask, write, isStored);
      const before = stripe.asked().native.length;
      const stored = await setup.stored(bench);
      for (const wanted of [inProgress, unknown]) {
        for (const door of doors) {
          const native = await compare.alone(`${name}, ${door}`, "native", ask, door, 200);
          calls.expected(bench, `${name}, ${door}`, { native, typescript: native }, wanted);
        }
        await databases
          .control()
          .query(
            `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
          );
      }
      compare.note(name, stripe.asked().native.length === before ? null : "asked Stripe again");
      compare.note(name, (await setup.stored(bench)) === stored ? null : "stored more");
    }
  await forget(bench);
}

/** A host without an account at Stripe leaves these tools to the TypeScript API, and so does one that is told to. */
export async function handedBack(bench: Bench) {
  // As the host behind the native one keeps them.
  await bench.keepAccountsWith("v2");
  for (const [name, settings] of [
    ["no account", { NATIVE_STRIPE_SECRET_KEY: "" }],
    ["told to", { PLATFORM_API_NATIVE_EXCEPT: "settlement:writes" }],
  ] as const) {
    await bench.restart(settings);
    const stripe = stripeOf(bench);
    await payouts.has(bench);
    stripe.answers(payouts.allWell);
    await calls.same(bench.compare, `${name}, a payout`, 200, asks(bench, pay), { relayed: true });
    await setup.has(bench, {});
    const theirs = setup.is("v2");
    stripe.answers([theirs, theirs, linked()]);
    await calls.same(bench.compare, `${name}, a page`, 200, asks(bench, open), { relayed: true });
    await setup.has(bench, {});
    stripe.answers([theirs]);
    await calls.same(bench.compare, `${name}, a look`, 200, asks(bench, look), { relayed: true });
    bench.compare.note(name, stripe.difference(1, { twins: bench.compare.twins }));
  }
  await bench.restart();
}
