import type { StripeConnectAccountsApi } from "@chase-sets/stripe-connect";
import { atOnce, type Bench } from "./bench";
import { accounts as callers } from "./callers";
import type { Ask } from "./compare";
import { ready } from "./settlement-changes";
import { bank, letters, recorded, refusal, told, whole, words } from "./settlement-preview";
import { asking, stripeOf } from "./settlement-stripe";
import {
  add,
  begins,
  closed,
  delivery,
  everywhere,
  failed,
  hears,
  namesOf,
  paid,
  stored,
  type Row,
} from "./settlement-webhook";
import { comesBack } from "./settlement-webhook-payouts";
import { keys, page, type Reply } from "./stripe";
import { event, outcomeOf, statusOf, type Outcome } from "./stripe-deliveries";
import { crowded, deaths, writesIn, type Death } from "./writes";

const email = "seller-contact@example.test";
const same = "ba_1:bank_account:US:usd:6789:new";

/**
 * What an interface of Stripe's calls the news of an account, and what of it is not taken in there. Accounts of the
 * second one send the names of the first as well.
 */
const news = {
  v1: ["account.updated", "v2.core.account.updated", "v2.core.account[requirements].updated"],
  v2: ["v2.core.account[requirements].updated", "v2.core.account[identity].updated"],
} as const;
const newsOf = (api: StripeConnectAccountsApi, reference: string, more: Row = {}) =>
  api === "v1"
    ? event(news.v1[0], { id: reference, object: "account" }, { account: reference, ...more })
    : event(news.v2[0], undefined, { related_object: { id: reference, type: "v2.core.account" }, ...more });

const pageOf = (n: number, change: Row): Row => ({
  ...ready,
  account_id: namesOf(n).account,
  provider_reference: namesOf(n).connected,
  payout_destination_fingerprint: null,
  ...change,
});
/** A seller's setup has this page, and says this in its own stream. */
async function setup(bench: Bench, n: number, change: Row = {}, own: Row | null = null) {
  await add(bench, "settlement_payout_readiness_pages", pageOf(n, change));
  if (own) await recorded(bench, pageOf(n, own));
}
const known = { payout_destination_fingerprint: same };
const elsewhere = { external_accounts: { data: [{ ...bank, last4: "1" }] } };
/** Stripe is asked whose an account is, and how it is after what is on record was read. */
const again = (reply: Reply) => [reply, reply];
const is = (api: StripeConnectAccountsApi, n: number, change: Row = {}): Reply => ({
  body: {
    ...whole[api],
    id: namesOf(n).connected,
    metadata: { chase_sets_account_id: namesOf(n).account },
    ...change,
  },
});

/** Stripe is asked how an account is that it has news of, and what it says is stored for whose account it is. */
export async function accounts(bench: Bench) {
  let n = 5_000;
  for (const api of ["v1", "v2"] as const) {
    await bench.keepAccountsWith(api);
    const case_ = async (
      name: string,
      outcome: Outcome,
      page: Row | null = {},
      reply: (n: number) => Reply = (n) => is(api, n),
      more: Row = {},
    ) => {
      n += 1;
      if (page !== null) await setup(bench, n, page);
      const report = newsOf(api, namesOf(n).connected, more);
      const replies = outcome === "taken" ? again(reply(n)) : [reply(n)];
      await hears(bench, `${api}: ${name}`, n, report, outcome, replies);
      return report;
    };
    const forget = () =>
      everywhere(bench, "DELETE FROM settlement_payout_readiness_pages WHERE account_id = $1", [namesOf(n).account]);

    for (const [name, change] of told[api]) await case_(name, "taken", {}, (n) => is(api, n, change));
    const report = await case_("it is told twice", "taken");
    await hears(bench, `${api}: it is told again`, n, report, "inbox-conflict", [is(api, n)]);
    await hears(bench, `${api}: it is told anew`, n, newsOf(api, namesOf(n).connected), "taken", again(is(api, n)));
    await forget();
    await hears(bench, `${api}: no page yet`, n, newsOf(api, namesOf(n).connected), "taken", again(is(api, n)));
    const noName = is(api, n, { metadata: null });
    await hears(bench, `${api}: no page and no name`, n, newsOf(api, namesOf(n).connected), "taken", again(noName));
    await setup(bench, n, { provider_reference: null });
    await hears(bench, `${api}: a page behind`, n, newsOf(api, namesOf(n).connected), "taken", again(is(api, n)));
    await setup(bench, n + 1, { provider_reference: namesOf(n).connected });
    const twice = again(is(api, n));
    await hears(bench, `${api}: two have it, and one is named`, n, newsOf(api, namesOf(n).connected), "taken", twice);
    await stored(bench, `${api}: the other of the two`, (n += 1));

    await case_("nobody has it", "handler-failure", null);
    await case_("nobody has it, nor does it say who", "handler-failure", null, (n) => is(api, n, { metadata: null }));
    await case_("it is somebody else's by its name", "ignored", {}, (n) =>
      is(api, n, { metadata: { chase_sets_account_id: callers.owner } }),
    );
    await case_("it is nobody's by its name", "ignored", {}, (n) =>
      is(api, n, { metadata: { chase_sets_account_id: "acc_else" } }),
    );
    await case_("another account is told of", "taken", {}, (n) => is(api, n, { id: `acct_other_${n}` }));
    await case_("an account without an id", "handler-failure", {}, (n) => is(api, n, { id: undefined }));
    await case_("seconds as text", "taken", {}, undefined, { created: " 1767000000 " });
    await case_("no time", "taken", {}, undefined, { created: undefined });
    await case_("a name with space", "taken", {}, undefined, {
      id: ` evt_parity_space_${api} `,
      account: ` ${namesOf(n + 1).connected} `,
    });
    for (const [name, reply] of [
      ["an account Stripe does not know", refusal(404)],
      ["a key that may not", refusal(403)],
      ["too many requests", refusal(429)],
      ["a failure of Stripe's", refusal(500)],
      ["no answer", { ends: "unsaid" }],
      ["half an answer", { body: whole[api], ends: "early" }],
      ["a page", { body: "<html></html>" }],
    ] as const satisfies readonly (readonly [string, Reply])[]) {
      await case_(name, "handler-failure", {}, () => reply);
      const second = newsOf(api, namesOf(n).connected);
      await hears(bench, `${api}: ${name} to the second look`, n, second, "handler-failure", [is(api, n), reply]);
      await hears(bench, `${api}: ${name}, and sent again`, n, second, "taken", again(is(api, n)));
    }
    // The second interface is asked for the bank accounts by themselves, after each look at the account.
    for (const [name, banks] of api === "v2"
      ? ([
          ["a list of bank accounts that fails", [refusal(500)]],
          ["a list of bank accounts that breaks off", [page([bank], true), { ends: "unsaid" }]],
          ["a list of bank accounts without its end", [{ body: { data: [] } }]],
        ] as const satisfies readonly (readonly [string, readonly Reply[]])[])
      : []) {
      const unsaid = (n: number): Reply => ({ ...is(api, n), banks });
      await case_(name, "handler-failure", {}, unsaid);
      const second = newsOf(api, namesOf(n).connected);
      await hears(bench, `${api}: ${name} to the second look`, n, second, "handler-failure", [is(api, n), unsaid(n)]);
      await hears(bench, `${api}: ${name}, and sent again`, n, second, "taken", again(is(api, n)));
    }
    const other = is(api, n, { metadata: { chase_sets_account_id: callers.owner } });
    const gone = newsOf(api, namesOf(n).connected);
    await hears(bench, `${api}: somebody else's by the second look`, n, gone, "handler-failure", [is(api, n), other]);
    await hears(bench, `${api}: somebody else's, sent again`, n, gone, "ignored", [other]);
    // What it says first only tells whose it is.
    const [, changed] = told[api][1];
    const newer = newsOf(api, namesOf(n).connected);
    await hears(bench, `${api}: it changes in between`, n, newer, "taken", [is(api, n, changed), is(api, n)]);
    n += 1;
    await setup(bench, n);
    for (const kind of [
      ...news[api].slice(1),
      "v2.core.account[configuration.recipient].updated",
      "account.application.deauthorized",
    ])
      await hears(
        bench,
        `${api}: news of a kind nobody takes in: ${kind}`,
        n,
        event(kind, { id: "x" }),
        "unknown-event",
      );
    await hears(bench, `${api}: news of no account`, n, event(news[api][0], { id: " " }), "schema-mismatch");
    await hears(bench, `${api}: news without data`, n, event(news[api][0], undefined), "schema-mismatch");
    for (const what of ["created", "updated", "deleted"]) {
      const kind = `account.external_account.${what}`;
      const card = { id: "ba_1", object: "bank_account", account: "acct_else" };
      const told = event(kind, card, { account: ` ${namesOf(n).connected} ` });
      await hears(bench, `${api}: ${kind}`, n, told, "taken", again(is(api, n)));
      const unnamed = event(kind, card, { related_object: { id: namesOf(n).connected } });
      await hears(bench, `${api}: ${kind} of no account`, n, unnamed, "schema-mismatch");
    }
    const old = newsOf("v1", namesOf(n).connected);
    await hears(bench, `${api}: news by the name of the first interface`, n, old, "taken", again(is(api, n)));
    const named = event(news[api][0], undefined, { account: namesOf(n).connected });
    await hears(bench, `${api}: news of who sent them`, n, named, "taken", again(is(api, n)));
  }

  const card = { object: "card", id: "card_1", country: null, currency: "usd", last4: "4242" };
  for (const api of ["v1", "v2"] as const) {
    await bench.keepAccountsWith(api);
    const goes = async (what: string, own: Row, change: Row, times: number, shown: Row = own) => {
      const name = `${api}: ${what}`;
      n += 1;
      await setup(bench, n, shown, own);
      const report = newsOf(api, namesOf(n).connected);
      await hears(bench, name, n, report, "taken", again(is(api, n, change)));
      await letters(bench, name, namesOf(n).account, times);
    };
    const nowhere = { ...known, contact_email: null };
    await goes("the first bank account", {}, {}, 0);
    await goes("the same bank account", known, {}, 0);
    await goes("the same, verified", known, { external_accounts: { data: [{ ...bank, status: "verified" }] } }, 0);
    await goes("another bank account", known, elsewhere, 2);
    await goes("another bank account, by the address on record", known, { ...elsewhere, email: null }, 2);
    await goes("another bank account, by the other name", known, { ...elsewhere, contact_email: "a@example.test" }, 2);
    await goes("another bank account and no address", nowhere, { ...elsewhere, email: " " }, 1);
    await goes("no bank account any more", known, { external_accounts: null }, 0);
    await goes("a card", known, { external_accounts: { data: [card] } }, 2);
    await goes("another bank account than on a page behind", known, {}, 0, { payout_destination_fingerprint: "ba_0" });
    await goes("another bank account, and none on the page", known, elsewhere, 2, {});
  }

  for (const text of [bench.hosts.logs(), bench.hosts.exported()]) {
    for (const hidden of [words, email, "at-stripe@example.test", "acct_parity_"])
      bench.compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
    // The end of a bank account's number, alone: a trace's name or a time can hold the same digits.
    const [number] = /.{0,60}(?<![0-9a-z.])6789(?![0-9a-z]).{0,20}/iu.exec(text) ?? [];
    bench.compare.note("what is logged", number === undefined ? null : `holds a number: ${number}`);
  }
}

const count = async (bench: Bench, n: number, kind: string) => {
  const { rows } = await bench.databases.on("native", "settlement").query<{
    events: number;
  }>("SELECT count(*)::int AS events FROM event_store_events WHERE strpos(stream_id, $1) > 0 AND event_type = $2", [namesOf(n).account.slice("acc_".length), kind]);
  return rows[0]!.events;
};

/** Somebody else stores how an account is while Stripe is asked for a report. Then it is asked again. */
export async function overtaken(bench: Bench) {
  let n = 5_900;
  const { align, gaps } = writesIn("settlement");
  const stripe = stripeOf(bench);
  await bench.keepAccountsWith("v1");
  for (const [name, outcome, after, asked] of [
    // What it says first is not stored, so it may be as old as it likes.
    ["somebody is first before the second look", "taken", [1], 2],
    ["somebody is first", "taken", [2], 3],
    ["somebody is first four times", "taken", [2, 3, 4, 5], 6],
    ["somebody is always first", "handler-failure", [2, 3, 4, 5, 6], 6],
  ] as const) {
    n += 1;
    await setup(bench, n, known, known);
    await align(bench);
    stripe.answers([], { ...is("v1", n), after: 700 });
    const report = delivery(newsOf("v1", namesOf(n).connected));
    const answers = bench.compare.same(name, statusOf(outcome), report);
    for (const times of after) {
      await asking(bench, times);
      await recorded(bench, pageOf(n, { payout_destination_fingerprint: "ba_0" }));
    }
    const is_ = outcomeOf((await answers).native.text);
    bench.compare.note(name, is_ === outcome ? null : `is ${is_}, not ${outcome}`);
    bench.compare.note(name, stripe.difference(asked));
    await stored(bench, name, n);
    await letters(bench, name, namesOf(n).account, outcome === "taken" ? 2 : 0);
    if (outcome === "taken") continue;
    // It is not remembered, so it is taken in when Stripe sends it again.
    stripe.answers(again(is("v1", n)));
    await bench.compare.same(`${name}, and it is sent again`, 200, report);
    await letters(bench, `${name}, and it is sent again`, namesOf(n).account, 2);
  }
  await bench.keepAccountsWith("v2");
  await gaps(bench);
}

/** The host dies or its caller leaves while a report is stored. Sent again, it ends as if nothing had been. */
export async function interruptions(bench: Bench) {
  let n = 6_000;
  await bench.keepAccountsWith("v1");
  const { dies, leaves, gaps } = writesIn("settlement");
  const stripe = stripeOf(bench);
  const inbox: Death = [
    "the inbox",
    {
      table: "settlement_money_movement_webhook_events",
      on: "BEFORE INSERT ON settlement_money_movement_webhook_events",
      when: "true",
    },
    false,
  ];
  const requests: Death = [
    "the word that it is back",
    {
      table: "settlement_provider_operations",
      on: "BEFORE UPDATE ON settlement_provider_operations",
      when: "NEW.status = 'succeeded'",
    },
    false,
  ];
  const isBack = (n: number) => (path: string) => {
    const [first, second] = comesBack(n);
    return path.endsWith("/reversals") ? second! : first!;
  };
  const failure = async (n: number) => {
    await begins(bench, n);
    stripe.answers([], isBack(n));
    return failed(n);
  };
  const completion = async (n: number) => {
    await begins(bench, n);
    return paid(n);
  };
  const moved = async (n: number) => {
    await setup(bench, n, known, known);
    stripe.answers([], is("v1", n, elsewhere));
    return newsOf("v1", namesOf(n).connected);
  };
  for (const [name, begun, found] of [
    ["completed", completion, [...deaths("settlement.payout.completed"), inbox]],
    [
      "failed",
      failure,
      [...deaths("settlement.payout.failed"), requests, ...deaths("settlement.wallet.ledger-entry-posted"), inbox],
    ],
    ["moved", moved, [...deaths("settlement.payout-readiness.recorded"), inbox]],
  ] as const)
    for (const death of found) {
      n += 1;
      const report = await begun(n);
      const ask = delivery(report);
      await dies(bench, death, ask, 400);
      const [at, , isStored] = death;
      const again = delivery(report);
      const what = `${name}, sent again after ${at}`;
      if (isStored) await bench.compare.alone(what, "native", again, "front", 200);
      else await bench.compare.same(what, 200, again);
      // How an account is is stored again when it is told again. So whoever stored it and could not remember the
      // report has it twice, and the other side once.
      if (!(name === "moved" && (isStored || at === "the inbox"))) await stored(bench, what, n);
    }
  for (const [name, begun, kind] of [
    ["completed", completion, "settlement.payout.completed"],
    ["moved", moved, "settlement.payout-readiness.recorded"],
  ] as const) {
    n += 1;
    const report = await begun(n);
    const ask = { ...delivery(report), body: report } satisfies Ask;
    await leaves(bench, deaths(kind)[0][1], ask, 1);
    const kept = async () =>
      (
        await bench.databases
          .on("native", "settlement")
          .query("SELECT FROM settlement_money_movement_webhook_events WHERE provider_event_id = $1", [report.id])
      ).rows.length;
    const until = Date.now() + 5_000;
    while ((await kept()) === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    await stored(bench, `${name}, and nobody waits`, n);
  }
  await bench.keepAccountsWith("v2");
  await gaps(bench);
}

/** Many reports at once, at either host, end as one of each would. */
export async function crowds(bench: Bench) {
  let n = 6_500;
  const { gaps } = writesIn("settlement");
  const stripe = stripeOf(bench);
  const crowd = async (name: string, reports: readonly Row[], expected: Readonly<Record<string, number>>) => {
    const many = Array.from({ length: crowded }, (_, at) => delivery(reports[Math.floor(at / 2) % reports.length]));
    await atOnce(bench, name, [200, 400], many);
    // Stripe sends again what was not answered with 200.
    for (const report of reports) await bench.compare.alone(`${name}, again`, "native", delivery(report), "front", 200);
    for (const [kind, times] of Object.entries(expected)) {
      const is = await count(bench, n, `settlement.${kind}`);
      bench.compare.note(name, is === times ? null : `${is} of ${kind}, not ${times}`);
    }
  };
  for (const reports of [1, 3]) {
    n += 1;
    await begins(bench, n);
    const told = Array.from({ length: reports }, () => paid(n));
    await crowd(`completed ${reports}`, told, { "payout.completed": 1, "payout.failed": 0 });

    n += 1;
    await begins(bench, n);
    // Stripe returns a transfer once, however often it is asked with one key.
    const [there, back] = comesBack(n);
    stripe.answers([], (path) => ({ ...(path.endsWith("/reversals") ? back! : there!), after: 20 }));
    await crowd(
      `failed ${reports}`,
      Array.from({ length: reports }, () => failed(n)),
      {
        "payout.failed": 1,
        "payout.monthly-request-released": 1,
        "payout.completed": 0,
        // One sale, two debits and what they were.
        "wallet.ledger-entry-posted": 5,
      },
    );
    const sent = stripe.asked().native.filter(({ method }) => method === "POST");
    const kinds = new Set(sent.map((one) => JSON.stringify(one))).size;
    bench.compare.note(`failed ${reports}`, kinds === 1 ? null : `asked for ${kinds} returns`);
  }
  n += 1;
  await bench.keepAccountsWith("v1");
  await setup(bench, n, known, known);
  stripe.answers([], is("v1", n, elsewhere));
  await crowd("moved", [newsOf("v1", namesOf(n).connected)], {});
  const { rows } = await bench.databases
    .on("native", "settlement")
    .query("SELECT FROM notification_outbox WHERE strpos(idempotency_key, $1) > 0", [namesOf(n).account]);
  bench.compare.note("moved", rows.length === 2 ? null : `told ${rows.length} times`);
  const times = await count(bench, n, "settlement.payout-readiness.recorded");
  bench.compare.note("moved", times > 1 ? null : "is not recorded");
  await bench.keepAccountsWith("v2");
  await gaps(bench);
}

/** A host that does not know how Stripe signs leaves its reports to the TypeScript API. */
export async function leftAlone(bench: Bench) {
  let n = 6_900;
  await writesIn("settlement").align(bench);
  for (const [name, settings] of [
    ["no secret", { STRIPE_CONNECT_WEBHOOK_SECRET: "" }],
    ["no account", { NATIVE_STRIPE_SECRET_KEY: "" }],
  ] as const) {
    await bench.restart(settings);
    const stripe = stripeOf(bench);
    stripe.answers([]);
    n += 1;
    await begins(bench, n);
    const report = paid(n);
    const { native } = await bench.compare.same(name, 200, delivery(report), { relayed: true });
    bench.compare.note(name, outcomeOf(native.text) === "taken" ? null : `says ${native.text}`);
    await bench.compare.same(`${name}, not signed`, 400, delivery(report, null), { relayed: true });
    await stored(bench, name, n);
  }
  await bench.restart();
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [keys.webhook, closed])
      bench.compare.note("what is logged", text.includes(hidden) ? "holds a secret" : null);
}
