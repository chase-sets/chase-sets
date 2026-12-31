import { atOnce, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { ready } from "./settlement-changes";
import { recorded, refusal } from "./settlement-preview";
import {
  account,
  align,
  before,
  begin,
  does,
  dies,
  gaps,
  has,
  is,
  kept,
  leaves,
  made,
  manage,
  none,
  notify,
  oddName,
  on,
  post,
  reference,
  refresh,
  same,
  secret,
  shown,
  stored,
  stream,
} from "./settlement-setup";
import { asking, stripeOf } from "./settlement-stripe";
import { everywhere, type Row } from "./settlement-webhook";
import type { Reply } from "./stripe";
import { minute } from "./times";
import { deaths, times } from "./writes";

/** What each interface says to anything that is asked of the seller's account. */
const says = (path: string): Reply => {
  if (path.startsWith("/v1/accounts?")) return none;
  if (path === "/v2/core/accounts" || path === "/v1/accounts") return made;
  if (path === "/v1/balance_settings") return kept;
  if (path === "/v1/account_sessions") return shown();
  return is("v2");
};
/** How often the native side has asked Stripe for this since it was last told what it says. */
const askedFor = (bench: Bench, end: string) =>
  stripeOf(bench)
    .asked()
    .native.filter(({ method, path }) => method === "POST" && path.endsWith(end));
const keyOf = ({ headers }: Readonly<{ headers: readonly string[] }>) => headers.find((one) => /^idem/u.test(one));

/** Everybody signed in this long ago. */
async function signedIn(bench: Bench, since: number) {
  const at = new Date(Date.now() - since).toISOString();
  for (const side of sides)
    await bench.databases
      .on(side, "auth")
      .query("UPDATE event_store_events SET recorded_at = $1 WHERE event_type = 'auth.session.started'", [at]);
}

/** Where a seller changes their account, for whoever signed in lately, and what Stripe wants to know, for anybody. */
export async function managed(bench: Bench) {
  await signedIn(bench, 0);
  const other = { metadata: { chase_sets_account_id: accounts.owner } };
  for (const api of ["v1", "v2"] as const) {
    await bench.keepAccountsWith(api);
    const own = is(api);
    for (const path of [manage, notify]) {
      const asks = async (
        name: string,
        status: number,
        page: Row | null,
        replies: readonly Reply[],
        body?: unknown,
      ) => {
        await has(bench, page);
        await does(bench, `${api}: ${path}: ${name}`, status, post(bench, path, body), replies, 0);
      };
      await asks("no account", 400, null, []);
      await asks("an empty reference", 400, { provider_reference: "" }, []);
      await asks("an empty name", 201, { provider_reference: " " }, [own, shown()]);
      await asks("an odd name", 201, { provider_reference: ` ${oddName} ` }, [is(api, { id: oddName }), shown()]);
      for (const body of ["", "null", "{"]) await asks(`a body of ${body}`, 201, {}, [own, shown()], body);
      for (const [name, change] of [
        ["it asks for who they are itself", { controller: null, defaults: null }],
        ["things are asked for here", { controller: { requirement_collection: "application" } }],
        [
          "things are asked for here, by the second interface",
          { defaults: { responsibilities: { requirements_collector: "application" } } },
        ],
        ["it names nobody", { metadata: null }],
        ["it is another one", { id: "acct_parity_2" }],
      ] as const)
        await asks(name, 201, {}, [is(api, change), shown()]);
      await asks("it is somebody else's", 400, {}, [is(api, other)]);
      for (const [name, reply] of [
        ["a key nobody knows", refusal(401)],
        ["a failure of Stripe's", refusal(500)],
        ["no answer", { ends: "unsaid" }],
        ["a page", { body: "<html></html>" }],
      ] as const satisfies readonly (readonly [string, Reply])[]) {
        await asks(`${name} to a look`, 400, {}, [reply]);
        await asks(`${name} to a form`, 400, {}, [own, reply]);
      }
      await asks("no secret", 400, {}, [own, shown({ client_secret: null })]);
      await asks("no end", 201, {}, [own, shown({ expires_at: null })]);
    }
  }
  // An account whose page has not heard of it.
  await has(bench);
  await does(bench, "a first account", 201, post(bench, begin), [none, made, is("v2"), kept, is("v2"), shown()], 2);
  for (const path of [manage, notify])
    await does(bench, `${path} before the page knows`, 201, post(bench, path), [is("v2"), shown()], 2);

  await has(bench, {});
  for (const [since, status] of [
    [14 * minute, 201],
    [16 * minute, 400],
  ] as const) {
    await signedIn(bench, since);
    const replies = status === 201 ? [is("v2"), shown()] : [];
    await does(bench, `signed in ${since} ago`, status, post(bench, manage), replies, 0);
    await does(bench, `a banner, signed in ${since} ago`, 201, post(bench, notify), [is("v2"), shown()], 0);
  }
  // It counts before whether there is an account.
  await has(bench);
  await does(bench, "signed in long ago, and no account", 400, post(bench, manage), [], 0);
  await signedIn(bench, 0);
  const agent: CallerName = "agent of payouts only";
  stripeOf(bench).answers([]);
  await bench.compare.same("an agent", 403, bench.at(manage, agent, { method: "POST", body: {} }));
  bench.compare.note("an agent", stripeOf(bench).difference(0));
}

/** A form is the TypeScript API's to show while a proof of Stripe's test mode is under way, or may be. */
export async function proofs(bench: Bench) {
  const { databases, compare } = bench;
  const stripe = stripeOf(bench);
  const control = databases.control();
  const window = (hours: number) =>
    control.query(
      `INSERT INTO evidence_window (window_id, state, opened_at, expires_at, retention_seconds, observed_mode, version)
        VALUES (repeat('a', 32), 'open', now() - $1 * interval '1 hour', now() - ($1 - 1) * interval '1 hour', 3600, 'test', 1)`,
      [hours],
    );
  const closed = () => control.query("DELETE FROM evidence_window");
  /** The native host leaves it to the TypeScript API, whatever that makes of it. */
  const left = async (name: string) => {
    for (const path of [begin, manage, notify]) {
      await has(bench, {});
      await align(bench);
      stripe.answers([], says);
      const known = await compare.alone(name, "typescript", post(bench, path));
      stripe.answers([], says);
      const { status, headers } = await compare.alone(name, "native", post(bench, path));
      const isLeft =
        status === known.status &&
        headers["cross-origin-opener-policy"] === known.headers["cross-origin-opener-policy"];
      compare.note(`${path} ${name}`, isLeft ? null : `is ${status}, not ${known.status}, or not left`);
    }
    // Looking again shows no form.
    await has(bench, {});
    await does(bench, `${refresh} ${name}`, 200, post(bench, refresh), [is("v2")], 1);
  };
  await signedIn(bench, 0);
  await window(0);
  await left("during a proof");
  await closed();
  await window(2);
  for (const path of [manage, notify]) {
    await has(bench, {});
    await does(bench, `${path} after a proof`, 201, post(bench, path), [is("v2"), shown()], 0);
  }
  await closed();
  await control.query("REVOKE SELECT ON evidence_window FROM platform_api_native");
  await left("when nobody can tell of a proof");
  await control.query("GRANT SELECT ON evidence_window TO platform_api_native");

  // One that begins after the request did, before the form is asked for.
  for (const path of [begin, manage, notify]) {
    await has(bench, {});
    await align(bench);
    stripe.answers([], (asked) => ({ ...says(asked), after: 300 }));
    const answer = compare.alone(`${path}, and a proof begins`, "native", post(bench, path), "front", 400);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await window(0);
    await answer;
    const asked = askedFor(bench, "/account_sessions").length;
    compare.note(`${path}, and a proof begins`, asked === 0 ? null : `asked for ${asked} forms`);
    await closed();
  }
}

/** The host dies or its caller leaves. The account that was made is found again by its key or on record. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const created = () => {
    const all = askedFor(bench, "/v2/core/accounts");
    return { times: all.length, keys: new Set(all.map((one) => `${keyOf(one)} ${one.body}`)).size };
  };
  const ask = post(bench, begin, { contactEmail: "seller@example.test" });
  for (const [path, done] of [
    [begin, 201],
    [refresh, 200],
  ] as const)
    for (const death of deaths("settlement.payout-readiness.recorded")) {
      const [name, , isStored] = death;
      await has(bench);
      stripe.answers([], says);
      await dies(bench, death, post(bench, path), 400, done);
      await compare.alone(`${path} after a death at ${name}`, "native", post(bench, path), "front", done);
      const { times: made_, keys } = created();
      // Once it is on record nobody asks for another, and until then it is asked for by the same words.
      const right = isStored ? 1 : 2;
      compare.note(
        `${path} after a death at ${name}`,
        made_ === right && keys === 1 ? null : `made ${made_} by ${keys}`,
      );
    }

  // Stripe makes the account and nobody hears of it.
  await has(bench);
  await align(bench);
  stripe.answers([none, { ends: "unsaid" }], says);
  await compare.same("an account nobody heard of", 400, ask);
  await compare.same("an account nobody heard of, again", 201, ask);
  compare.note("an account nobody heard of", stripe.difference(undefined, { twins: compare.twins }));
  await same(bench, "an account nobody heard of", 2);
  const { times: asked, keys } = created();
  compare.note("an account nobody heard of", asked === 2 && keys === 1 ? null : `made ${asked} by ${keys}`);

  await has(bench);
  stripe.answers([], says);
  await leaves(
    bench,
    {
      table: "event_store_events",
      on: "BEFORE INSERT ON event_store_events",
      when: "NEW.event_type = 'settlement.payout-readiness.recorded'",
    },
    ask,
    2,
    201,
  );
  await gaps(bench);
}

/** Somebody else stores how the account is while Stripe is asked. Then what it says is old, and it is asked again. */
export async function overtaken(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await signedIn(bench, 0);
  await bench.keepAccountsWith("v1");
  const other: Row = { ...ready, account_id: account, payout_destination_fingerprint: "ba_0" };
  const case_ = async (
    name: string,
    status: number,
    path: string,
    /** After how many questions somebody else is first, each time. */
    after: readonly number[],
    asked: number,
    events: number,
    letters: number,
  ) => {
    await has(bench, {}, before);
    await align(bench);
    stripe.answers([], (asked) => ({ ...(asked === "/v1/account_sessions" ? shown() : is("v1")), after: 700 }));
    const answers = compare.same(name, status, post(bench, path));
    for (const times of after) {
      await asking(bench, times);
      await recorded(bench, other);
    }
    await answers;
    compare.note(name, stripe.difference(asked, { twins: compare.twins }));
    await same(bench, name, events, letters);
  };
  await case_("a refresh, and somebody is first", 200, refresh, [1], 2, 3, 2);
  await case_("a refresh, and somebody is first four times", 200, refresh, [1, 2, 3, 4], 5, 6, 2);
  await case_("a refresh, and somebody is always first", 400, refresh, [1, 2, 3, 4, 5], 5, 6, 0);
  await case_("a form, and somebody is first", 201, begin, [1], 4, 4, 2);
  // The form is shown once, and the account is asked for again.
  await case_("a form, and somebody is first behind it", 201, begin, [3], 4, 4, 2);
  // What came with the form is old by then, so the account is asked for five more times.
  await case_("a form, and somebody is always first behind it", 400, begin, [3, 4, 5, 6, 7, 8], 8, 8, 0);
  compare.note("forms", askedFor(bench, "/account_sessions").length === 1 ? null : "were asked for again");
  await bench.keepAccountsWith("v2");
  await gaps(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const db = on(bench, "native");
  await signedIn(bench, 0);
  for (const path of [begin, refresh]) {
    await has(bench);
    await align(bench);
    stripe.answers([], (asked) => ({ ...says(asked), after: 40 }));
    const done = path === begin ? 201 : 200;
    const before = await stored(bench);
    const answers = await atOnce(
      bench,
      `a first account at ${path}`,
      [done, 400],
      times(() => post(bench, path)),
    );
    const right = answers.filter(({ status }) => status === done).length;
    const events = (await stored(bench)) - before;
    // One who lost to another may have stored the account and shown nothing.
    const least = path === begin ? 2 * right : right;
    compare.note(path, right > 0 && events >= least ? null : `${right} answers and ${events} events`);
    const all = askedFor(bench, "/v2/core/accounts");
    const ways = new Set(all.map((one) => `${keyOf(one)} ${one.body}`));
    compare.note(path, all.length > 0 && ways.size === 1 ? null : `an account is made in ${ways.size} ways`);
    const { rows } = await db.query<{ names: string }>(
      `SELECT string_agg(DISTINCT payload->>'providerReference', ' ') AS names
        FROM event_store_events WHERE stream_id = $1`,
      [stream],
    );
    compare.note(path, rows[0]!.names === reference ? null : `there are ${rows[0]!.names}`);
    const forms = askedFor(bench, "/account_sessions").map(keyOf);
    compare.note(path, new Set(forms).size === forms.length ? null : "forms share a key");
  }
  await everywhere(bench, "DELETE FROM settlement_payout_readiness_pages WHERE account_id = $1", [account]);
  await gaps(bench);
}

/** Without an account at Stripe all of it is left to the TypeScript API, and without the proofs the forms are. */
export async function handedBack(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  for (const [name, settings, formsOnly] of [
    ["no database of proofs", { PLATFORM_CONTROL_DATABASE_URL: "" }, true],
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }, false],
    ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "settlement:writes" }, false],
  ] as const) {
    await bench.restart(settings);
    await signedIn(bench, 0);
    for (const [path, status, replies] of [
      [begin, 201, 3],
      [manage, 201, 2],
      [notify, 201, 2],
      [refresh, 200, 1],
    ] as const) {
      await has(bench, {});
      await align(bench);
      stripe.answers([], says);
      const ask: Ask = post(bench, path);
      await compare.same(`${path} with ${name}`, status, ask, { relayed: !(formsOnly && path === refresh) });
      compare.note(`${path} with ${name}`, stripe.difference(replies, { twins: compare.twins }));
      await same(bench, `${path} with ${name}`);
    }
  }
  await bench.restart();
  compare.note("what is logged", bench.hosts.logs().includes(secret) ? "holds a secret" : null);
}
