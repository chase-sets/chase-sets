import type { StripeConnectAccountsApi } from "@chase-sets/stripe-connect";
import { everyCaller, type Bench, type Subject } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as identity from "./identity-fixtures";
import { ready } from "./settlement-changes";
import { bank, letters, recorded, refusal, told, whole, words } from "./settlement-preview";
import { settlementAtStripe, stripeOf } from "./settlement-stripe";
import { add, everywhere, type Row } from "./settlement-webhook";
import { keys, type Reply } from "./stripe";
import { ago, day } from "./times";
import { writesIn } from "./writes";

/** A seller has a payout account made at Stripe, and is shown Stripe's forms for it. */
export const settlementSetsUp: Subject = {
  ...settlementAtStripe,
  grants: {
    ...settlementAtStripe.grants,
    identity: ["SELECT ON identity_accounts, identity_users, event_store_events"],
  },
};

export const { align, stored, dies, leaves, crowd, gaps } = writesIn("settlement");

export const on = ({ databases }: Bench, side: Side) => databases.on(side, "settlement");
export const begin = "/payout-setup/embedded-session";
export const manage = "/payout-setup/account-management-embedded-session";
export const notify = "/payout-setup/notification-banner-session";
export const refresh = "/payout-setup/refresh";
/** Has no payout account until it is said, and nobody knows where they are reached. */
export const seller: CallerName = "recovery";
export const account = accounts.recovery;
export const reference = whole.v1.id;
export const stream = `settlement.payout-readiness-${account}`;
const user = id("usr", 4);

export const post = ({ at }: Bench, path: string, body: unknown = {}): Ask =>
  at(path, seller, { method: "POST", body });

/** What Stripe says of the account it was just asked for, and how it is. */
export const made: Reply = { body: { id: reference, object: "account" } };
export const is = (api: StripeConnectAccountsApi, change: Row = {}): Reply => ({ body: { ...whole[api], ...change } });
/** A page of the payout accounts that Stripe has. The seller's own id is years old, so it is read before one is made. */
export const listed = (data: readonly unknown[] = [], has_more = false): Reply => ({
  body: { object: "list", data, has_more },
});
export const none = listed();
export const kept: Reply = { body: { object: "balance_settings" } };
export const secret = "accs_parity_secret_words";
export const oddName = "acct parity/1?";
export const shown = (change: Row = {}): Reply => ({
  body: {
    object: "account_session",
    account: reference,
    client_secret: secret,
    expires_at: 1_798_761_600,
    livemode: false,
    ...change,
  },
});

/** The seller has nothing on record at all, or this page, or this at the start of their own stream. */
export async function has(bench: Bench, page: Row | null = null, first: Row | null = null) {
  await everywhere(bench, "DELETE FROM settlement_payout_readiness_pages WHERE account_id = $1", [account]);
  await everywhere(bench, "DELETE FROM event_store_events WHERE stream_id = $1", [stream]);
  await everywhere(bench, "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await everywhere(bench, "DELETE FROM notification_outbox");
  if (page) await add(bench, "settlement_payout_readiness_pages", { ...ready, account_id: account, ...page });
  if (first) await recorded(bench, { ...ready, account_id: account, ...first });
}

/** Both sides have stored the same of the seller's setup, and so many events, and told them so often. */
export async function same(bench: Bench, name: string, events?: number, told?: number) {
  const rows = (what: string, table: string, order: string) =>
    bench.compare.rows(
      `${name}: ${what}`,
      (side) => on(bench, side),
      `SELECT (to_jsonb(row) - 'global_position')::text AS row FROM ${table} row WHERE stream_id = '${stream}' ORDER BY ${order}`,
    );
  const are = await rows("events", "event_store_events", "stream_version");
  await rows("the stream", "event_store_streams", "stream_id");
  bench.compare.note(name, events === undefined || are === events ? null : `stored ${are} events, not ${events}`);
  await letters(bench, name, account, told);
}

/** Both sides answer the same, have asked Stripe for the same, once for every reply, and store so many events. */
export async function does(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  replies: readonly Reply[],
  events: number,
  letters = 0,
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers(replies);
  const answers = await compare.same(name, status, ask);
  compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
  compare.note(name, answers.native.text.includes(words) ? "tells what Stripe said" : null);
  await same(bench, name, events, letters);
  return answers;
}

/** Where payouts went before, and another bank account than that. Only the first interface tells of it. */
export const before: Row = { payout_destination_fingerprint: "ba_1:bank_account:US:usd:6789:new" };
export const elsewhere: Row = { external_accounts: { data: [{ ...bank, last4: "1" }] } };

/** Whatever may be said instead of an answer, and whether Stripe did then what it is only told to do. */
export const instead: readonly (readonly [string, Reply, boolean])[] = [
  ["a key nobody knows", refusal(401), false],
  ["a request Stripe refuses", refusal(400), false],
  ["what Stripe does not know", refusal(404), false],
  ["a conflict", refusal(409), false],
  ["too many requests", refusal(429), false],
  ["a failure of Stripe's", refusal(500), false],
  ["a page", { body: "<html></html>" }, true],
  ["half an answer", { body: { id: reference }, ends: "early" }, true],
  ["no answer", { ends: "unsaid" }, false],
];

/** Who may ask for a form, and that nobody is told more than that it cannot be shown. */
export async function callers(bench: Bench) {
  const { compare } = bench;
  await bench.databases.control().query("GRANT SELECT ON evidence_window TO platform_api_native");
  const stripe = stripeOf(bench);
  stripe.answers([], refusal(401));
  await everyCaller(bench, "payouts.setup", [
    ["POST", begin, 400],
    ["POST", manage, 400],
    ["POST", notify, 400, { needs: ["payouts.view"] }],
    ["POST", refresh, 400],
  ]);
  compare.note("every caller", stripe.difference(undefined, { twins: compare.twins }));
  compare.note("Stripe at all", stripe.asked().native.length > 0 ? null : "was not asked");
}

/** A form for a first account, for one that is on record, and for one whose page is behind. */
export async function begun(bench: Bench) {
  const asks = post(bench, begin);
  const other = { metadata: { chase_sets_account_id: accounts.owner } };
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const own = is(api);
    const first = [none, made, own, kept];
    const starts = async (
      name: string,
      status: number,
      page: Row | null,
      replies: readonly Reply[],
      events: number,
      ask = asks,
    ) => {
      await has(bench, page);
      return does(bench, `${api}: ${name}`, status, ask, replies, events);
    };
    await starts("a first account", 201, null, [...first, own, shown()], 2);
    // The page has not heard of it yet.
    await does(bench, `${api}: the same account`, 201, asks, [own, own, shown()], 4);
    await does(bench, `${api}: somebody else's by now`, 400, asks, [is(api, other)], 4);
    await starts("an account on a page", 201, {}, [own, own, shown()], 2);
    // Stripe is asked for whatever is written down.
    const unnamed = { provider_reference: " " };
    await starts("an account without a name on a page", 201, unnamed, [own, own, shown()], 2);
    await starts("one without a name, and of nobody", 400, unnamed, [is(api, { metadata: null })], 0);
    await starts("a page without an account", 201, { provider_reference: "" }, [...first, own, shown()], 2);
    const oddly = is(api, { id: oddName });
    await starts("an odd name", 201, { provider_reference: ` ${oddName} ` }, [oddly, oddly, shown()], 2);
    await starts(
      "a first account by an odd name",
      201,
      null,
      [none, { body: { id: ` ${oddName} ` } }, oddly, kept, oddly, shown()],
      2,
    );

    for (const [name, change] of told[api]) {
      const so = is(api, change);
      await starts(name, 201, {}, [so, so, shown()], 2);
    }
    const nobody = is(api, { metadata: null });
    await starts("a first account that names nobody", 400, null, [none, made, nobody, kept], 0);
    await starts("a first account of somebody else", 400, null, [none, made, is(api, other), kept], 0);
    await starts("an account of somebody else", 400, {}, [is(api, other)], 0);
    await starts("somebody else's at the second look", 400, {}, [own, is(api, other)], 1);
    const moved = is(api, { id: "acct_parity_2" });
    await starts("another account of theirs", 201, {}, [moved, moved, shown()], 2);
    await starts("another account of nobody", 400, {}, [is(api, { id: "acct_parity_2", metadata: null })], 0);
    await starts("another account at the second look", 201, {}, [own, moved, shown()], 2);
    const lost = is(api, { id: "acct_parity_2", metadata: null });
    await starts("another account of nobody at the second look", 400, {}, [own, lost, shown()], 1);
    await starts("a first account by another name", 201, null, [none, made, moved, kept, moved, shown()], 2);
    await starts("an account without a name", 400, null, [none, { body: { object: "account", id: " " } }], 0);
    await starts("a look without a name", 400, {}, [is(api, { id: undefined })], 0);

    // Whatever fails, nothing that comes after it is asked for.
    const all = [...first, own, shown()];
    for (const [at, what] of [
      "the list",
      "the account",
      "a look",
      "how it pays out",
      "another look",
      "the form",
    ].entries())
      for (const [name, reply, isDone] of instead) {
        const goesOn = isDone && at === 3;
        const replies = [...all.slice(0, at), reply, ...(goesOn ? all.slice(at + 1) : [])];
        await starts(`${name} to ${what}`, goesOn ? 201 : 400, null, replies, goesOn ? 2 : at < 4 ? 0 : 1);
      }
  }

  const own = is("v1");
  const moved = is("v1", elsewhere);
  for (const [name, replies] of [
    ["another bank account", [moved, moved, shown()]],
    ["another bank account by the second look", [own, moved, shown()]],
  ] as const) {
    await has(bench, {}, before);
    await does(bench, `a form, and ${name}`, 201, asks, replies, 3, 2);
  }
  const forms = async (name: string, status: number, change: Row) => {
    await has(bench, {});
    await does(bench, `a form with ${name}`, status, asks, [own, own, shown(change)], status === 201 ? 2 : 1);
  };
  await forms("no secret", 400, { client_secret: undefined });
  await forms("an empty secret", 400, { client_secret: "  " });
  await forms("a secret with space", 201, { client_secret: ` ${secret} ` });
  await forms("no end", 201, { expires_at: null });
  await forms("an end that is none", 201, { expires_at: "soon" });
  await forms("an end as text", 201, { expires_at: "1798761600" });
  await forms("an end as a time", 201, { expires_at: "2027-01-01T00:00:00Z" });
  await forms("an end with a part of a second", 201, { expires_at: 1_798_761_600.5 });
  await forms("an end that is too far away", 400, { expires_at: 1e17 });

  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, secret, reference, oddName, "at-stripe@example.test"])
      bench.compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}

/** Where a seller is reached: as Identity knows them, and else as the request says. */
export async function contacts(bench: Bench) {
  const { databases, ports } = bench;
  for (const api of ["v1", "v2"] as const) {
    await bench.keepAccountsWith(api);
    const own = is(api, { email: null });
    const begins = async (name: string, body: unknown, isReached: boolean, page: Row | null = null) => {
      const start = page ? [own] : [none, made, own, kept];
      const tells: readonly Reply[] = isReached ? [is(api)] : [];
      await has(bench, page);
      await does(bench, `${api}: ${name}`, 201, post(bench, begin, body), [...start, ...tells, own, shown()], 2);
    };
    const given = async (what: string) => {
      const from = (contactEmail: unknown) => ({ contactEmail });
      await begins(`an address, ${what}`, from("seller@example.test"), true);
      await begins(`an address with space, ${what}`, from("  seller@example.test\n"), true);
      await begins(`an address in other words, ${what}`, from('"\u00e9 \u{1F409}"+&=%@example.test\u2028'), true);
      await begins(`an address for an account that is there, ${what}`, from("seller@example.test"), true, {});
    };
    await given("nobody knows them");
    for (const contactEmail of ["", " ", 5, null, ["a@b.test"], undefined]) {
      const name = `an address that is ${JSON.stringify(contactEmail)}`;
      await begins(name, { contactEmail }, false);
      await begins(`${name}, for an account that is there`, { contactEmail }, false, {});
    }
    for (const body of ["", "{", "[]", "5", '"a@b.test"']) await begins(`a body of ${body}`, body, false);
    for (const path of [begin, refresh]) {
      await has(bench);
      await does(bench, `${api}: ${path} with null`, 400, post(bench, path, "null"), [], 0);
    }
    const lost = post(bench, begin, { contactEmail: "seller@example.test" });
    for (const [name, reply, isDone] of instead) {
      const after = isDone ? [own, shown()] : [];
      await has(bench, {});
      await does(
        bench,
        `${api}: ${name} to an address`,
        isDone ? 201 : 400,
        lost,
        [own, reply, ...after],
        isDone ? 2 : 1,
      );
    }

    // Each side's own API tells it who they are.
    process.env.CHASE_SETS_INTERNAL_API_ORIGIN = `http://127.0.0.1:${ports().typescript.front}`;
    try {
      const people = "identity_users";
      const known = async (primary_email: string | null) => {
        for (const side of sides) {
          const db = databases.on(side, "identity");
          await db.query(`DELETE FROM ${people} WHERE user_id = $1`, [user]);
          await db.query(
            `INSERT INTO ${people} (user_id, display_name, given_name, family_name, primary_email, status, updated_at)
              VALUES ($1, 'Row', 'Row', 'Four', $2, 'active', $3)`,
            [user, primary_email, ago(day)],
          );
        }
      };
      await known(" known@example.test ");
      await given("and they are known");
      await begins("no body for one who is known", "null", true);
      await has(bench);
      await does(bench, `${api}: ${refresh} with null, known`, 400, post(bench, refresh, "null"), [], 0);
      await has(bench);
      await does(bench, `${api}: a refresh of one who is known`, 200, post(bench, refresh), [none, made, own, kept], 1);
      await known(null);
      await given("and they have none");
      await begins("no address at all", {}, false);
      await known(" ");
      await given("and theirs is empty");
      if (api === "v2") {
        // Their own events are ahead of the page.
        for (const side of sides)
          await identity.tell(databases.on(side, "identity"), "user", user, [
            [
              "created",
              {
                userId: user,
                displayName: "Stream",
                givenName: "Stream",
                familyName: "Four",
                primaryEmail: "stream@example.test",
              },
            ],
          ]);
        await given("and their events say another");
      }
    } finally {
      delete process.env.CHASE_SETS_INTERNAL_API_ORIGIN;
      for (const side of sides) {
        const db = databases.on(side, "identity");
        await db.query("DELETE FROM identity_users WHERE user_id = $1", [user]);
        for (const table of ["event_store_events", "event_store_streams"])
          await db.query(`DELETE FROM ${table} WHERE stream_id = $1`, [`identity.user-${user}`]);
      }
    }
  }
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    bench.compare.note("what is logged", text.includes("@example.test") ? "holds an address" : null);
}

/** A setup that is looked at again, which has an account made for whoever has none. */
export async function refreshed(bench: Bench) {
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const own = is(api);
    const looks = async (
      name: string,
      status: number,
      page: Row | null,
      replies: readonly Reply[],
      events: number,
      body: unknown = {},
    ) => {
      await has(bench, page);
      await does(bench, `${api}: ${name}`, status, post(bench, refresh, body), replies, events);
    };
    const first = [none, made, own, kept];
    await looks("no account", 200, null, first, 1);
    await does(bench, `${api}: the same again`, 200, post(bench, refresh), [own], 2);
    await looks("no account, and one is named", 200, null, first, 1, { providerReference: "acct_else" });
    for (const [name, change] of told[api]) await looks(name, 200, {}, [is(api, change)], 1);
    for (const providerReference of [reference, ` ${reference} `, "", " ", 5, null, ["acct_else"]])
      await looks(`it is named ${JSON.stringify(providerReference)}`, 200, {}, [own], 1, { providerReference });
    await looks("another is named", 400, {}, [], 0, { providerReference: "acct_else" });
    const other = { metadata: { chase_sets_account_id: accounts.owner } };
    const nobody = { metadata: null };
    const moved = { id: "acct_parity_2" };
    await looks("it is somebody else's", 400, {}, [is(api, other)], 0);
    await looks("it is another one", 400, {}, [is(api, moved)], 0);
    await looks("it is another one of nobody", 400, {}, [is(api, { ...moved, ...nobody })], 0);
    await looks("a first one names nobody", 400, null, [none, made, is(api, nobody), kept], 0);
    await looks("a first one is somebody else's", 400, null, [none, made, is(api, other), kept], 0);
    await looks("a first one by another name", 200, null, [none, made, is(api, moved), kept], 1);
    // Where payouts went before is what the seller's own stream says, whatever is on the page.
    for (const [name, page, first, change, letters] of [
      ["the bank account of before", before, before, {}, 0],
      ["another bank account", before, before, elsewhere, 2],
      ["another bank account than on a page behind", { payout_destination_fingerprint: "ba_0" }, before, {}, 0],
      ["another bank account, and none on the page", {}, before, elsewhere, 2],
      ["another bank account, and no address", {}, { ...before, contact_email: null }, { ...elsewhere, email: " " }, 1],
      ["no bank account any more", before, before, { external_accounts: null }, 0],
    ] as const) {
      await has(bench, page, first);
      const isTold = api === "v1" ? letters : 0;
      await does(bench, `${api}: ${name}`, 200, post(bench, refresh), [is(api, change)], 2, isTold);
    }
    const address = post(bench, refresh, { contactEmail: "seller@example.test" });
    await has(bench, {}, before);
    const nameless = is(api, { ...elsewhere, email: null });
    await does(
      bench,
      `${api}: another bank account, and an address`,
      200,
      address,
      [nameless],
      2,
      api === "v1" ? 2 : 0,
    );
    for (const [name, reply] of instead) await looks(`${name} to a look`, 400, {}, [reply], 0);
    for (const [name, reply] of instead) await looks(`${name} to a first account`, 400, null, [none, reply], 0);
  }
}
