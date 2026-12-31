import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import { AUTH_SESSION_COOKIE_NAME, resolveRolePermissions } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { refusal } from "./settlement-preview";
import {
  account,
  align,
  begin,
  does,
  has,
  instead,
  is,
  kept,
  listed,
  made,
  none,
  on,
  post,
  reference,
  refresh,
  shown,
} from "./settlement-setup";
import { stripeOf } from "./settlement-stripe";
import type { Row } from "./settlement-webhook";
import type { Reply } from "./stripe";
import { hour } from "./times";

const cutShort = "payout-account-lookup-incomplete";
const named = (owner: unknown, change: Row = {}) => ({
  id: reference,
  object: "account",
  metadata: { chase_sets_account_id: owner },
  ...change,
});
const theirs = (change: Row = {}) => named(account, change);
const others = [named(accounts.owner, { id: "acct_1" }), { id: "acct_2", metadata: null }, { id: "acct_3" }];

/** An account that was made before and is on no record is found by the seller it names, and no second one is made. */
export async function found(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const own = is(api);
    const looks = async (name: string, status: number, replies: readonly Reply[]) => {
      await has(bench);
      await does(bench, `${api}: ${name}`, status, post(bench, refresh), replies, status === 200 ? 1 : 0);
    };
    const [one, anew] = [listed([...others, theirs()]), [made, own, kept]];
    await looks("one is there", 200, [one, own, kept]);
    await has(bench);
    await does(bench, `${api}: a form for one`, 201, post(bench, begin), [one, own, kept, own, shown()], 2);
    await looks("the owner's name has space", 200, [listed([named(` ${account} `)]), own, kept]);
    await looks("its own name has space", 200, [listed([theirs({ id: ` ${reference} ` })]), own, kept]);
    await looks("it is on another page", 200, [listed(others, true), one, own, kept]);
    await looks("it is on the first of two", 200, [listed([theirs(), ...others], true), none, own, kept]);
    await looks("others only", 200, [listed(others), ...anew]);
    await looks("others only, on two pages", 200, [listed(others, true), listed(others), ...anew]);
    const gone = is(api, { closed: true });
    await looks("it is closed", 200, [one, gone, ...anew]);
    await looks("it is deleted", 200, [one, { body: { id: reference, object: "account", deleted: true } }, ...anew]);
    await looks("it is closed in other words", 200, [one, is(api, { closed: "true", deleted: 1 }), kept]);
    await looks("it is there twice", 400, [listed([theirs(), theirs()]), own, own]);

    // What the list says is not enough.
    await looks("it names nobody itself", 400, [one, is(api, { metadata: null })]);
    const other = { metadata: { chase_sets_account_id: accounts.owner } };
    await looks("it names somebody else itself", 400, [one, is(api, other)]);
    await looks("it goes by another name", 200, [one, is(api, { id: "acct_parity_2" }), kept]);
    for (const [name, reply] of instead) {
      await looks(`${name} to a look at it`, 400, [one, reply]);
      await looks(`${name} to another page`, 400, [listed(others, true), reply]);
    }
    for (const [name, body] of [
      ["null", null],
      ["nothing", {}],
      ["a text", '"list"'],
      ["no accounts", { has_more: false }],
      ["accounts that are none", { data: {}, has_more: false }],
      ["no word of more", { data: [theirs()] }],
      ["more as a text", { data: [], has_more: "false" }],
      ["an account that is null", { data: [null], has_more: false }],
      ["an owner that is a number", { data: [named(5)], has_more: false }],
      ["their account without a name", { data: [theirs({ id: null })], has_more: false }],
      ["their account with an empty name", { data: [theirs({ id: " " })], has_more: false }],
      ["more after nothing", { data: [], has_more: true }],
      ["more after one without a name", { data: [{ object: "account" }], has_more: true }],
    ] as const)
      await looks(`a list with ${name}`, 400, [{ body }]);

    // Several are looked at in no order of their own.
    const both = [theirs(), theirs({ id: "acct_parity_2" })];
    const several = async (name: string, status: number, second: Row, asked: number) => {
      await has(bench);
      await align(bench);
      stripe.answers([], (path) => {
        if (path.startsWith("/v1/accounts?")) return listed(both);
        if (path === "/v1/balance_settings") return kept;
        return is(api, path.includes("acct_parity_2") ? { id: "acct_parity_2", ...second } : {});
      });
      await compare.same(`${api}: ${name}`, status, post(bench, refresh));
      compare.note(name, stripe.difference(asked, { twins: compare.twins, isUnordered: true }));
    };
    await several("two are there", 400, {}, 3);
    await several("two are there, and one is closed", 200, { closed: true }, 4);
  }

  // A seller waits for the list no longer than this. Then one is made even if there was more to read.
  const cuts = () => bench.hosts.logs().split(cutShort).length - 1;
  const late: Reply = { ...listed([theirs()]), after: 4_600 };
  const isTold = async (name: string, status: number, replies: readonly Reply[], times: number) => {
    const before = cuts();
    await has(bench);
    await does(bench, name, status, post(bench, refresh), replies, 1);
    const told = cuts() - before;
    compare.note(name, told === times ? null : `is told of ${told} times, not ${times}`);
  };
  const own = is("v1");
  await isTold("the list is late", 200, [late, made, own, kept], 2);
  await isTold("another page is late", 200, [listed(others, true), late, made, own, kept], 2);
  await isTold("another page is late, and one was found", 200, [listed([theirs()], true), late, own, kept], 0);
  const endless = Array.from({ length: 100 }, () => listed(others, true));
  await isTold("a list without an end", 200, [...endless, made, own, kept], 2);
}

/** Somebody whose account here is this new, as they are signed in on both sides. */
async function newcomer(bench: Bench, n: number) {
  const [user, sessionId, theirAccount] = [id("usr", n), id("ses", 2_000 + n), createId("acc")];
  const secret = `session_${randomBytes(24).toString("base64url")}`;
  const expires = new Date(Date.now() + hour).toISOString();
  for (const side of sides) {
    const db = bench.databases.on(side, "auth");
    await insert(db, "auth_identity_accounts", {
      account_id: theirAccount,
      name: "newcomer",
      display_name: "newcomer",
      account_type: "personal",
      status: "active",
    });
    await insert(db, "auth_identity_user_memberships", {
      membership_id: id("mbr", 2_000 + n),
      user_id: user,
      account_id: theirAccount,
      role_key: "owner",
      role_permissions: resolveRolePermissions("owner"),
      status: "active",
    });
    await insert(db, "auth_identity_users", {
      user_id: user,
      display_name: "Newcomer",
      given_name: "New",
      family_name: "Comer",
      primary_email: "newcomer@example.test",
      status: "active",
      contact_methods: [{ type: "email", value: "newcomer@example.test", verifiedAt: new Date().toISOString() }],
      social_login_links: [],
    });
    await authModule.createServices(db, {}).sessions.commandHandler({
      streamId: `auth.session-${sessionId}`,
      command: {
        type: "StartSession",
        sessionId,
        userId: user,
        accountId: theirAccount,
        availableAccountIds: [theirAccount],
        authenticationMethod: "passkey",
        expiresAt: expires,
      },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: user, forAccountId: theirAccount },
      } as unknown as EventStoreContext,
    });
    await insert(db, "identity_session_tokens", {
      session_id: sessionId,
      token_hash: createHash("sha256").update(secret).digest("hex"),
      expires_at: expires,
    });
  }
  return { theirAccount, headers: { cookie: `${AUTH_SESSION_COOKIE_NAME}=${secret}` } };
}

/** While Stripe surely knows the key of a first account, the accounts are read only once it refuses to make one. */
export async function young(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  let people = 100;
  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const looks = async (
      name: string,
      status: number,
      replies: (own: Row, theirs: ReturnType<typeof named>) => readonly Reply[],
    ) => {
      const { theirAccount, headers } = await newcomer(bench, ++people);
      const own = { metadata: { chase_sets_account_id: theirAccount } };
      const said = replies(own, named(theirAccount));
      const ask = { ...bench.at(refresh, "nobody", { method: "POST", body: {} }), headers };
      await align(bench);
      stripe.answers(said);
      await compare.same(`${api}: ${name}`, status, ask);
      compare.note(name, stripe.difference(said.length, { twins: compare.twins }));
      const events = await compare.rows(
        `${api}: ${name}`,
        (side) => on(bench, side),
        `SELECT (to_jsonb(row) - 'global_position')::text AS row FROM event_store_events row
          WHERE stream_id = 'settlement.payout-readiness-${theirAccount}' ORDER BY stream_version`,
      );
      compare.note(name, events === (status === 200 ? 1 : 0) ? null : `stored ${events} events`);
    };
    const asIs = (change: Row): Reply => is(api, change);
    await looks("a new seller", 200, (own) => [made, asIs(own), kept]);
    for (const status of [400, 401, 404, 409, 429, 500]) {
      const refused = refusal(status);
      await looks(`${status}, and one is there`, 200, (own, one) => [refused, listed([one]), asIs(own), kept]);
      await looks(`${status}, and none is there`, 400, () => [refused, none]);
    }
    const refused = refusal(409);
    await looks("the look at a new one is refused", 200, (own, one) => [made, refused, listed([one]), asIs(own), kept]);
    await looks("two are there", 400, (own, one) => [refused, listed([one, one]), asIs(own), asIs(own)]);
    await looks("it is closed", 400, (own, one) => [refused, listed([one]), asIs({ ...own, closed: true })]);
    await looks("it names nobody itself", 400, (_, one) => [refused, listed([one]), asIs({ metadata: null })]);
    await looks("a list nobody can read", 400, () => [refused, { body: {} }]);
    await looks("a list that is refused too", 400, () => [refused, refusal(500)]);
    // Nobody knows what became of these, so the same is asked again, by the same key.
    for (const [name, reply] of [
      ["no answer", { ends: "unsaid" }],
      ["a page", { body: "<html></html>" }],
      ["an account without a name", { body: { object: "account" } }],
    ] as const satisfies readonly (readonly [string, Reply])[])
      await looks(name, 400, () => [reply]);
  }
}
