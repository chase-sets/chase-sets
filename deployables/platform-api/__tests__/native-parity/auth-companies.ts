import { createHash, randomBytes } from "node:crypto";
import { AUTH_SESSION_COOKIE_NAME, resolveRolePermissions } from "@chase-sets/auth-context";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  confirmed,
  identityEvent,
  made,
  noPasskeys,
  person,
  proofs,
  recorded,
  unproven,
  updating,
  type Loss,
  type Person,
} from "./auth-codes";
import { admitted, founders } from "./auth-links";
import { current } from "./auth-reads";
import { committing, inserted, keeping, post, refused, session } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { strike, trap } from "./collections-failures";
import { codeOf, type Said } from "./companies";
import type { Answer, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { ago, day, hour, minute } from "./times";

const doors = ["front", "back"] as const satisfies readonly Door[];
const other = (door: Door): Door => (door === "front" ? "back" : "front");
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const plain = { address: true } as const;
/** A login is one more way to sign in. */
export const linking = ["auth-method-enabled", "social-login-linked"] as const;
const page = "/sell?x=1";
const details = `/account/check-details?returnTo=${encodeURIComponent(page)}`;
const workspace = "shop.test";

type Company = "google" | "facebook";
type Profile = Readonly<Record<string, unknown>>;
let subjects = 0;
/** What a company calls somebody, which is in no log. */
export const subject = () => `sub-${(subjects += 1)}-by-company`;
/** A login as Identity was told of it. */
const linked = (providerSubject: string, more: JsonObject = {}): JsonObject => ({
  providerName: "google",
  providerSubject,
  email: "linked@example.test",
  linkedAt: "2026-12-01T00:00:00.000Z",
  ...more,
});
/** What the company says of somebody whose address it has seen. */
export const google = (sub: string, email: string | undefined, more: Profile = {}): Said => ({
  profile: { sub, email, email_verified: true, ...more },
});
/** Somebody with a login that both contexts know. */
export const withLogin = async (
  bench: Bench,
  sub: string,
  how: Parameters<typeof person>[1] = plain,
  more?: JsonObject,
) => person(bench, { ...how, links: [linked(sub, more)], logins: [linked(sub, more)] });

/** What somebody was sent to a company with. */
async function sent({ databases }: Bench, row: Readonly<Record<string, unknown>> = {}) {
  const state = `social_${randomBytes(18).toString("hex")}`;
  for (const side of sides)
    await insert(databases.on(side, "auth"), "identity_social_login_states", {
      state_hash: digest(state),
      provider_name: "google",
      journey: "sign-in",
      return_to: page,
      expires_at: ago(-day),
      created_at: ago(0),
      ...row,
    });
  return state;
}
type Headers = Readonly<Record<string, string>>;
const coming = (bench: Bench, asked: Readonly<Record<string, string>>, headers: Headers = {}, company = "google") =>
  bench.at(`/social/${company}/callback?${new URLSearchParams(asked)}`, "nobody", { headers });
const back = (bench: Bench, state: string, said: Said, headers?: Headers, company?: Company) =>
  coming(bench, { state, code: codeOf(said) }, headers, company);
/** With what nobody has come back with yet. */
export const backNew = async (
  bench: Bench,
  said: Said,
  row: Readonly<Record<string, unknown>> = {},
  headers?: Headers | ((state: string) => Headers),
) => {
  const state = await sent(bench, row);
  const own = typeof headers === "function" ? headers(state) : headers;
  return back(bench, state, said, own, row.provider_name as Company | undefined);
};

const secretIn = ({ headers }: Answer) =>
  /\b(?:session|acct|social)_[0-9a-f]{36}\b/u.exec(`${headers["set-cookie"]} ${headers.location}`)?.[0] ?? null;
const hashOf = (answer: Answer) => {
  const secret = secretIn(answer);
  return secret && digest(secret);
};
/** A browser is sent on, and told so without a word. */
export async function goes(bench: Bench, name: string, ask: AskOf, door: Door = "front") {
  const answers = await bench.compare.same(name, 302, ask, { door, hashOf });
  bench.compare.note(name, answers.native.text === "" ? null : "says something");
  return answers;
}
/** Turned away, for this reason and with nothing given. What `clears` names is taken from them. */
export async function away(bench: Bench, name: string, code: string, ask: AskOf, more: Away = {}) {
  const { at = "/sign-in", to, door, clears } = more;
  const { native, typescript } = await goes(bench, name, ask, door);
  const wanted = new URLSearchParams({ socialLoginError: code, ...(to === undefined ? {} : { returnTo: to }) });
  const { location } = native.headers;
  bench.compare.note(name, location === `${at}?${wanted}` ? null : `goes to ${location?.slice(0, 200)}`);
  const isGiven = [native, typescript].some(({ headers }) => {
    const set = headers["set-cookie"];
    return clears === undefined ? set !== undefined : !set?.startsWith(`${clears}=; `) || !set.includes("Max-Age=0");
  });
  bench.compare.note(name, isGiven ? "gives something" : null);
}
type Away = Readonly<{ at?: string; to?: string; door?: Door; clears?: string }>;
/** Where somebody links a login whom the company alone cannot tell. */
const linkStart = (returnTo = page, company: Company = "google") =>
  `/api/auth/social/${company}/start?${new URLSearchParams({ journey: "link", returnTo })}`;

const signedIn = (answer: Answer) => ({ cookie: `${AUTH_SESSION_COOKIE_NAME}=${secretIn(answer)}` });
type In = Readonly<{ to?: string; door?: Door; account?: string; user?: string; isNew?: boolean; tls?: boolean }>;
/** Signed in and sent to a page, and let in at both hosts of either side, but for somebody Auth has yet to read of. */
export async function lets(bench: Bench, name: string, ask: AskOf, how: In = {}) {
  const { to = page, door = "front", account, user, isNew = false, tls = false } = how;
  const { compare } = bench;
  const answers = await goes(bench, name, ask, door);
  const { location } = answers.native.headers;
  compare.note(name, location === to ? null : `goes to ${location?.slice(0, 200)}`);
  const areGiven = sides.every((side) => secretIn(answers[side])?.startsWith("session_"));
  compare.note(name, areGiven ? null : "lets nobody in");
  if (!areGiven) return answers;
  const isSecure = answers.native.headers["set-cookie"]?.includes("Secure") ?? false;
  compare.note(name, isSecure === tls ? null : isSecure ? "is only for a page over TLS" : "may go without TLS");
  for (const at of doors) {
    const title = `${name}, let in at the ${at}`;
    const ask = (side: Side) => bench.at(current, "nobody", { headers: signedIn(answers[side]) });
    const { native } = await compare.same(title, isNew ? 401 : 200, ask, { door: at });
    for (const one of [account ?? "", user ?? ""])
      compare.note(title, native.text.includes(one) ? null : "is somebody else or elsewhere");
  }
  return answers;
}
export const theirs = ({ user }: Person) => ({ user, account: accounts.owner });

const overTls = { "x-forwarded-proto": "https" };
/** The TypeScript host believes what a proxy says that it was asked, as the native one always does here. */
async function behindProxy(run: () => Promise<unknown>) {
  process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS = "true";
  try {
    await run();
  } finally {
    delete process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS;
  }
}

/** Where somebody is sent, and what is kept of it until they are back. */
export async function leaving(bench: Bench) {
  const { compare, at } = bench;
  const start = "/social/google/start";
  const pages = [
    ["without a page", ""],
    ["for a page", `?returnTo=${encodeURIComponent(page)}`],
    ["to register", "?journey=registration&returnTo=%2Fcollection"],
    ["for what nobody comes for", "?journey=other&returnTo=/a&returnTo=/b"],
    ["for a page of another site", "?returnTo=https%3A%2F%2Felsewhere.example.test%2F"],
    ["for one that only looks like ours", "?returnTo=%2F%2Felsewhere.example.test"],
    ["for one with a backslash", "?returnTo=%2F%5Celsewhere.example.test"],
    ["for one with a control character", "?returnTo=%2Fa%09b"],
    ["for one that is not written well", "?returnTo=%2Fa%zz+b%E9"],
    ["for one in other letters", "?returnTo=/caf%C3%A9%3Fq%3D%F0%9F%82%A1%23top"],
    ["for an empty one", "?returnTo="],
  ] as const;
  const leaves = async (name: string, query: string, headers: Headers = {}) => {
    for (const door of doors) {
      const title = `leaving ${name}, ${door}`;
      const { native } = await goes(bench, title, at(`${start}${query}`, "nobody", { headers }), door);
      const to = native.headers.location ?? "";
      compare.note(title, to.startsWith("https://accounts.google.com/o/oauth2/v2/auth?") ? null : "goes elsewhere");
      compare.note(title, secretIn(native)?.startsWith("social_") ? null : "takes nothing along");
    }
  };
  for (const [name, query] of pages) await leaves(name, query);
  await behindProxy(() => leaves("over TLS", "?returnTo=%2Fsell", overTls));
  for (const by of ["owner", "agent", "checkout guest", "expired session"] as const) {
    await goes(bench, `leaving as the ${by}`, at(start, by));
    await goes(bench, `leaving to link as the ${by}`, at(`${start}?journey=link&returnTo=%2Faccount`, by));
  }
  await away(bench, "leaving to link as nobody", "authentication_required", at(`${start}?journey=link`, "nobody"));
  await goes(bench, "asking only for the head", at(start, "nobody", { method: "HEAD" }));
  const noWorkspace = "Google Workspace SSO is not configured for admin sign-in.";
  for (const [name, path, words] of [
    ["to nobody we know", "/social/nothing/start", "Social login provider is unsupported."],
    ["to one that is off", "/social/facebook/start", "Social login is not configured for this provider."],
    ["to one that is no admin's", "/social/facebook/start?journey=admin", "Admin SSO only supports Google Workspace."],
    ["for the admin site", "/admin/social/google/start", noWorkspace],
    ["for its new pages", "/admin/pilot/social/google/start", noWorkspace],
    ["for the admin site as before", `${start}?journey=admin`, noWorkspace],
  ] as const)
    for (const door of doors) await refused(bench, `leaving ${name}, ${door}`, 404, words, at(path, "nobody"), door);
}

export async function comingBack(bench: Bench) {
  const { compare, at } = bench;
  for (const door of doors) {
    const sub = subject();
    const owner = await withLogin(bench, sub, { ...plain, others: 1 });
    await lets(bench, `a login of theirs, ${door}`, await backNew(bench, google(sub, owner.email)), {
      ...theirs(owner),
      door,
    });
    await recorded(bench, `a login of theirs, ${door}`, owner.user, []);
    // Whose it is does not hang on the address.
    for (const [name, email, more] of [
      ["without an address", undefined, {}],
      ["with one nobody has", "elsewhere@example.test", {}],
      ["with one nobody has seen", owner.email, { email_verified: false }],
    ] as const) {
      const said = google(` ${sub}\u00a0`, email, more);
      await lets(bench, `a login ${name}, ${door}`, await backNew(bench, said), { ...theirs(owner), door });
    }
    const [headers] = owner.others;
    await compare.same(`a login of theirs, ${door}, others`, 200, at(current, "nobody", { headers }));

    // An address the company has seen says who somebody is, and from then on the login does.
    const [found, login] = [await person(bench, { ...plain, others: 1 }), subject()];
    const written = google(login, `  ${found.email.toUpperCase()} `);
    await lets(bench, `an address of theirs, ${door}`, await backNew(bench, written), { ...theirs(found), door });
    await recorded(bench, `an address of theirs, ${door}`, found.user, linking);
    const again = google(login, undefined);
    await lets(bench, `the same login, ${door}`, await backNew(bench, again), { ...theirs(found), door: other(door) });
    await recorded(bench, `the same login, ${door}`, found.user, linking);

    // The first time an address is shown to be theirs, what was set up before it ends.
    const [first, theirFirst] = [await person(bench, unproven), subject()];
    const proving = `a first proof by a company, ${door}`;
    const proof = await backNew(bench, google(theirFirst, first.email));
    await lets(bench, proving, proof, { ...theirs(first), door, to: details });
    await recorded(bench, proving, first.user, [noPasskeys, ...linking, confirmed]);
    for (const headers of [first.headers, ...first.others])
      await compare.same(`${proving}, from before`, 401, at(current, "nobody", { headers }));
    await lets(bench, `${proving}, and then`, await backNew(bench, google(theirFirst, first.email)), {
      ...theirs(first),
      door: other(door),
    });

    // Also where an operator confirmed it before they did.
    const said = { ...unproven, address: true, saidBy: "an operator" } as const;
    const [stated, theirStated] = [await person(bench, said), subject()];
    const stating = `a first proof by a company of what an operator confirmed, ${door}`;
    const shows = await backNew(bench, google(theirStated, stated.email));
    await lets(bench, stating, shows, { ...theirs(stated), door, to: details });
    await recorded(bench, stating, stated.user, [noPasskeys, ...linking]);

    // Whoever is signed in links whatever login they show.
    const [linker, own] = [await person(bench, plain), subject()];
    const row = { journey: "link", return_to: "/account/security" };
    const shown = google(own, "another@example.test", { email_verified: false });
    const link = { ...theirs(linker), door, to: "/account/security" };
    for (const name of ["linking a login", "linking it again"]) {
      await lets(bench, `${name}, ${door}`, await backNew(bench, shown, row, linker.headers), link);
      await recorded(bench, `${name}, ${door}`, linker.user, linking);
    }
    await lets(bench, `a login that was linked, ${door}`, await backNew(bench, shown), { ...theirs(linker), door });
  }

  // Whoever acts for several accounts chooses one of them first.
  for (const [n, [journey, door]] of (
    [
      ["sign-in", "front"],
      ["registration", "back"],
    ] as const
  ).entries()) {
    const [several, sub] = [await person(bench, plain), subject()];
    await member(bench, several, accounts.stranger, "viewer");
    const name = `a login for several accounts, ${n}`;
    const answers = await goes(bench, name, await backNew(bench, google(sub, several.email), { journey }), door);
    const to = `/account/select?returnTo=${encodeURIComponent(page)}`;
    compare.note(name, answers.native.headers.location === to ? null : "goes elsewhere");
    const areAsked = sides.every((side) => secretIn(answers[side])?.startsWith("acct_"));
    compare.note(name, areAsked ? null : "is not asked");
    if (!areAsked) continue;
    const from = { "x-forwarded-for": `2001:db8:61::${n + 1}` };
    const choose = (side: Side) => {
      const choice = { selectionToken: secretIn(answers[side]), accountId: accounts.stranger };
      return post(bench, "/account-selection/complete", choice, "nobody", from);
    };
    await session(bench, `${name}, chosen`, choose, accounts.stranger, other(door));
  }

  // Whoever leaves at one host comes back at the other.
  for (const door of doors) {
    const who = await person(bench, plain);
    const name = `leaving at the ${door}`;
    const start = `/social/google/start?returnTo=${encodeURIComponent(page)}`;
    const left = await goes(bench, name, at(start, "nobody"), door);
    const said = google(subject(), who.email);
    const ask = (side: Side) => back(bench, secretIn(left[side]) ?? "", said);
    await lets(bench, `${name}, and back`, ask, { ...theirs(who), door: other(door) });
  }
  // A page over TLS is given cookies that go nowhere else, though the API itself is asked without it.
  await behindProxy(async () => {
    for (const door of doors) {
      const who = await person(bench, plain);
      const ask = await backNew(bench, google(subject(), who.email), {}, overTls);
      await lets(bench, `over TLS, ${door}`, ask, { ...theirs(who), door, tls: true });
    }
  });
  // A login that somebody signs in with by now shows an address of theirs that nobody had confirmed.
  const later = subject();
  const unconfirmed = await withLogin(bench, later, { number: true });
  const seen = await backNew(bench, google(later, unconfirmed.email));
  await lets(bench, "an address that is confirmed", seen, theirs(unconfirmed));
  await recorded(bench, "an address that is confirmed", unconfirmed.user, [confirmed]);
}

let members = 0;
/** Somebody acts for one more account. */
async function member({ databases }: Bench, { user }: Person, account: string, role: "viewer" | "platform-admin") {
  const membership_id = id("mbr", 8_000 + (members += 1));
  for (const side of sides)
    await insert(databases.on(side, "auth"), "auth_identity_user_memberships", {
      membership_id,
      user_id: user,
      account_id: account,
      role_key: role,
      role_permissions: resolveRolePermissions(role),
      status: "active",
    });
}

export async function turnedAway(bench: Bench) {
  const { compare, at } = bench;
  const link = { journey: "link" };
  const who = await person(bench, plain);
  const good = google(subject(), who.email);
  for (const door of doors) {
    for (const [name, asked] of [
      ["nothing", {}],
      ["no state", { code: codeOf(good) }],
      ["a state nobody has", { state: `social_${"0".repeat(36)}`, code: codeOf(good) }],
      ["one that is over", { state: await sent(bench, { expires_at: ago(minute) }), code: codeOf(good) }],
      ["one that was used", { state: await sent(bench, { consumed_at: ago(minute) }), code: codeOf(good) }],
      ["one for another company", { state: await sent(bench, { provider_name: "facebook" }), code: codeOf(good) }],
    ] as const)
      await away(bench, `back with ${name}, ${door}`, "invalid_state", coming(bench, asked), { door });
    for (const [company, code] of [
      ["nothing", "unsupported_provider"],
      ["facebook", "provider_not_configured"],
    ] as const)
      await away(bench, `back from ${company}, ${door}`, code, coming(bench, {}, {}, company), { door });
    // It is used up, whatever comes of it.
    const once = await sent(bench);
    await lets(bench, `once, ${door}`, back(bench, once, good), { ...theirs(who), door });
    for (const again of doors)
      await away(bench, `twice, ${door}, ${again}`, "invalid_state", back(bench, once, good), { door: again });
    const without = await sent(bench, { journey: "registration" });
    for (const asked of [{ state: without }, { state: without, code: codeOf(good) }] as Record<string, string>[])
      await away(bench, `${Object.keys(asked).length} of two, ${door}`, "invalid_state", coming(bench, asked), {
        door,
      });
  }

  // The company does not say who it was.
  const failing: readonly (readonly [string, Said | string])[] = [
    ["a code it does not know", "x"],
    ["no token", { ...good, statuses: [500, 200] }],
    ["a token that is not JSON", { ...good, token: "x" }],
    ["an empty token", { ...good, token: { access_token: " " } }],
    ["a token that is a number", { ...good, token: { access_token: 7 } }],
    ["no profile", { ...good, statuses: [200, 403] }],
    ["a profile that is not JSON", { profile: "x" }],
    ["a profile that is a list", { profile: [] }],
    ["a profile without a name of theirs", { profile: { email: who.email, email_verified: true } }],
    ["one whose name is a number", { profile: { sub: 7, email: who.email, email_verified: true } }],
  ];
  for (const [n, [name, said]] of failing.entries()) {
    const journey = n % 2 ? "registration" : "sign-in";
    const code = typeof said === "string" ? said : codeOf(said);
    const ask = coming(bench, { state: await sent(bench, { journey }), code });
    await away(bench, `the company says ${name}`, "provider_failed", ask, { at: n % 2 ? "/register" : "/sign-in" });
  }

  // Nobody can tell whose the login is.
  for (const door of doors) {
    for (const [name, email] of [
      ["no address", undefined],
      ["an empty address", ""],
    ] as const) {
      const ask = await backNew(bench, google(subject(), email), { journey: "registration" });
      await away(bench, `${name}, ${door}`, "verified_email_required", ask, { door, at: "/register" });
    }
    for (const email_verified of [false, undefined, "true"]) {
      const ask = await backNew(bench, google(subject(), who.email, { email_verified }), { journey: "registration" });
      const name = `an address that is seen: ${email_verified}, ${door}`;
      await away(bench, name, "verified_email_required", ask, { door, to: linkStart() });
    }
    const nobody = await backNew(bench, good, { ...link, return_to: "/caf\u00e9?q=a b&c" });
    const to = linkStart("/caf\u00e9?q=a b&c");
    await away(bench, `linking as nobody, ${door}`, "authentication_required", nobody, { door, to });
    const bare = await backNew(bench, google(subject(), undefined), link, who.headers);
    await away(bench, `linking without an address, ${door}`, "verified_email_required", bare, { door });
  }
  await recorded(bench, "whose address was not seen", who.user, linking);

  // A login is of one person.
  const [mine, both] = [subject(), subject()];
  const owner = await withLogin(bench, mine);
  await withLogin(bench, both);
  const second = await withLogin(bench, both);
  for (const door of doors) {
    const taken = await backNew(bench, google(mine, who.email), link, who.headers);
    await away(bench, `a login of somebody else, ${door}`, "provider_already_linked", taken, { door });
    for (const [name, headers] of [
      ["signing in", undefined],
      ["linking", second.headers],
    ] as const) {
      const ask = await backNew(bench, google(both, second.email), headers ? link : {}, headers);
      await away(bench, `${name} with a login of two, ${door}`, "provider_link_repair_required", ask, { door });
    }
  }
  const address = google(mine, who.email);
  await lets(bench, "a login with somebody else's address", await backNew(bench, address), theirs(owner));

  // Whoever may not sign in any more.
  for (const status of ["suspended", "closed"]) {
    const sub = subject();
    const gone = await withLogin(bench, sub, { ...plain, status });
    for (const [name, one] of [
      ["with their login", sub],
      ["with a new one", subject()],
    ] as const) {
      const ask = await backNew(bench, google(one, gone.email), { journey: "registration" });
      await away(bench, `somebody ${status} ${name}`, "user_unavailable", ask, { at: "/register" });
    }
    await recorded(bench, `somebody ${status}`, gone.user, []);
  }
  // What is from before a first proof lets nobody in.
  const proven = ago(day);
  const [early, late] = [subject(), subject()];
  const before = await withLogin(bench, early, { ...plain, proven }, { linkedAt: ago(2 * day).replace("456Z", "Z") });
  await withLogin(bench, late, { ...plain, proven }, { linkedAt: ago(hour).replace("456Z", "Z") });
  const unseen = (sub: string) => google(sub, undefined);
  for (const door of doors) {
    const old = await backNew(bench, unseen(early));
    await away(bench, `a login from before a proof, ${door}`, "authentication_required", old, { door });
    const begun = await backNew(bench, unseen(late), { created_at: ago(2 * day) });
    await away(bench, `a sign-in from before a proof, ${door}`, "authentication_required", begun, { door });
  }
  await lets(bench, "a login from after a proof", await backNew(bench, unseen(late)), { account: accounts.owner });
  await compare.same("whoever had the login before", 200, at(current, "nobody", { headers: before.headers }));
}

let newcomers = 0;
/** An address nobody has yet. */
const nobodys = () => `by-company-${(newcomers += 1)}@example.test`;

/** Whoever has no sign-in yet is registered by their first login, where they may be. */
export async function registering(bench: Bench) {
  const uninvited = "registration_admission_required";
  const isNew = true;
  for (const [n, [journey, at]] of (
    [
      ["sign-in", "/sign-in"],
      ["registration", "/register"],
    ] as const
  ).entries()) {
    const door = doors[n]!;
    const [unasked, waited] = [nobodys(), nobodys()];
    const ask = await backNew(bench, google(subject(), unasked), { journey });
    await away(bench, `somebody new who was not asked in, ${journey}`, uninvited, ask, { door, at });
    await made(bench, `somebody new who was not asked in, ${journey}`, unasked, 0);
    await admitted(bench, waited, 91 + n);
    const name = `somebody the waitlist let in, ${journey}`;
    await lets(bench, name, await backNew(bench, google(subject(), waited), { journey }), { door, isNew });
    await made(bench, name, waited, 3);
    await founders(bench, name, waited, 1);
  }
  await bench.admit({ mode: "open" });
  for (const [name, profile, door] of [
    ["somebody new", {}, "front"],
    ["somebody new, behind", {}, "back"],
    ["with a name", { name: "  Company Newcomer ", given_name: " Company ", family_name: "Newcomer" }, "front"],
    ["with a name, behind", { name: "Company Second", given_name: "Company" }, "back"],
    ["with an empty name", { name: " ", family_name: "Only" }, "front"],
    ["with a name that is a number", { name: 7, given_name: 7 }, "front"],
  ] as const) {
    const [email, sub] = [nobodys(), subject()];
    const title = `${name}, by a company`;
    await lets(bench, title, await backNew(bench, google(sub, email, profile)), { door, isNew });
    await made(bench, title, email, 3);
    await founders(bench, title, email, 0);
    // Auth has not read of them yet.
    const again = await backNew(bench, google(sub, email, profile));
    await away(bench, `${title}, again`, "user_unavailable", again, { door: other(door) });
    // By the address they are found as whom they registered.
    const more = await backNew(bench, google(subject(), email, profile));
    await lets(bench, `${title}, another login`, more, { door: other(door), isNew });
    await made(bench, `${title}, another login`, email, 3);
  }
  for (const [name, said, code] of [
    ["with a control character", "Company\u0007Bell", "text_control_character"],
    ["with an override", "Company \u202egnirts", "text_direction_override"],
    ["with a link", "Company http://elsewhere.example.test", "text_unsafe_link"],
  ] as const)
    for (const door of doors) {
      const email = nobodys();
      const title = `a name ${name} by a company, ${door}`;
      await refused(
        bench,
        title,
        400,
        `"code":"${code}"`,
        await backNew(bench, google(subject(), email, { name: said })),
        door,
      );
      await made(bench, title, email, 0);
    }
  for (const door of doors) {
    const email = nobodys();
    const title = `a name somebody has by a company, ${door}`;
    const taken = google(subject(), email, { name: " company\u3000 NEWCOMER " });
    const ask = await backNew(bench, taken, { journey: "registration" });
    await away(bench, title, "identity_conflict", ask, { door, at: "/register" });
    await made(bench, title, email, 0);
  }
  await bench.admit();
}

/** The admin site is for the people of a workspace, and each page of it for those who may see it. */
export async function staff(bench: Bench) {
  const { at, databases } = bench;
  await bench.admit(undefined, { workspaces: [` ${workspace.toUpperCase()}`] });
  const of = (sub: string, email: string, more: Said = {}): Said => ({ ...google(sub, email), workspace, ...more });
  const signIn = "/access/sign-in";
  for (const [site, start, isNamed] of [
    ["web", "/admin/social/google/start?", true],
    ["pilot", "/admin/pilot/social/google/start?", true],
    ["legacy", "/social/google/start?journey=admin&", false],
  ] as const) {
    for (const hint of ["", "/catalog/", "/access/accounts/acc_1?tab=a#b", "/nothing", "//x", "/catalog/scopes%2Fx"])
      await goes(
        bench,
        `${site} for ${hint || "no page"}`,
        at(`${start}returnTo=${encodeURIComponent(hint)}`, "nobody"),
      );
    for (const door of doors) {
      const title = `${site}, ${door}`;
      const [admin, sub] = [await person(bench, plain), subject()];
      await member(bench, admin, accounts.platform, "platform-admin");
      const left = await goes(bench, title, at(`${start}returnTo=%2Fcatalog`, "nobody"), door);
      const returning = (side: Side) => back(bench, secretIn(left[side]) ?? "", of(sub, admin.email));
      const to = { user: admin.user, account: accounts.platform, to: "/catalog", door: other(door) };
      await lets(bench, `${title}, and back`, returning, to);
      await recorded(bench, `${title}, and back`, admin.user, linking);

      const kept = { returnTo: "/catalog", policy: site === "legacy" ? "legacy" : "catalog", surface: site };
      const row = { journey: "admin", return_to: "/catalog", admin_destination: kept };
      const again = await backNew(bench, of(sub, admin.email), row);
      await lets(bench, `${title}, again`, again, { ...to, door });
      const denied = async (name: string, code: string, said: Said, more: object = {}) =>
        away(bench, `${title}, ${name}`, code, await backNew(bench, said, { ...row, ...more }), { door, at: signIn });
      await denied("from no workspace", "workspace_domain_required", google(sub, admin.email));
      const elsewhere = of(sub, admin.email, { workspace: "elsewhere.test" });
      await denied("from another workspace", "workspace_domain_required", elsewhere);
      await denied("nobody we know", "admin_user_required", of(subject(), nobodys()));
      const viewer = await person(bench, plain);
      await denied("somebody who may not", "admin_permission_required", of(subject(), viewer.email));
      await recorded(bench, `${title}, somebody who may not`, viewer.user, []);
      const seen = subject();
      const linkedViewer = await withLogin(bench, seen);
      await denied("whose login is linked", "admin_permission_required", of(seen, linkedViewer.email));
      await denied("that fails", "provider_failed", { ...of(sub, admin.email), statuses: [500, 200] });
      if (isNamed) {
        const unseen = { ...google(sub, admin.email, { email_verified: false }), workspace };
        await denied("whose address was not seen", "verified_email_required", unseen);
        await denied("with somebody else's login", "provider_already_linked", of(seen, admin.email));
      }
      for (const [name, damage] of [
        ["another policy", { policy: "root" }],
        ["another page", { returnTo: "https://elsewhere.example.test/" }],
        ["no site", { surface: "elsewhere" }],
      ] as const)
        await denied(`kept with ${name}`, "invalid_state", of(sub, admin.email), {
          admin_destination: { ...kept, ...damage },
        });
      const state = await sent(bench, row);
      const where = { door, at: isNamed ? signIn : "/sign-in" };
      await away(bench, `${title}, without a code`, "invalid_state", coming(bench, { state }), where);
    }
  }
  // One from before the pages were kept is for the site as it was.
  const [old, sub] = [await person(bench, plain), subject()];
  await member(bench, old, accounts.platform, "platform-admin");
  const row = { journey: "admin", return_to: "/access/users" };
  const to = { user: old.user, account: accounts.platform, to: "/access/users" };
  await lets(bench, "a page that was not kept", await backNew(bench, of(sub, old.email), row), to);
  // The workspace may be told with the profile alone.
  const told = google(sub, old.email, { hd: workspace });
  await lets(bench, "a workspace of the profile", await backNew(bench, told, row), to);
  // Whoever may see the page for several accounts chooses.
  await member(bench, old, accounts.stranger, "platform-admin");
  const choice = await goes(bench, "for several accounts of the site", await backNew(bench, of(sub, old.email), row));
  const { location } = choice.native.headers;
  const isAsked = location === "/access/account-select?returnTo=%2Faccess%2Fusers";
  bench.compare.note("for several accounts of the site", isAsked ? null : "goes elsewhere");
  for (const side of sides)
    await databases
      .on(side, "auth")
      .query("DELETE FROM identity_account_selection_tokens WHERE user_id = $1", [old.user]);
  await bench.admit();
}

/** Facebook does not say whether an address was seen, and more than one workspace is asked for as any. */
export async function anotherCompany(bench: Bench) {
  const { at } = bench;
  await bench.admit(undefined, { facebook: true, workspaces: [workspace, "b.test", workspace] });
  const facebook = (sub: string, email?: string): Said => ({
    profile: { id: sub, email, name: "Company Third", first_name: "Company", last_name: "Third" },
  });
  const row = { provider_name: "facebook" };
  await goes(bench, "leaving for any workspace", at("/admin/social/google/start", "nobody"));
  const onlyGoogle = "Admin SSO only supports Google Workspace.";
  for (const door of doors) {
    await goes(
      bench,
      `leaving for the other company, ${door}`,
      at("/social/facebook/start?returnTo=/a", "nobody"),
      door,
    );
    const admin = at("/social/facebook/start?journey=admin", "nobody");
    await refused(bench, `the other company for the admin site, ${door}`, 404, onlyGoogle, admin, door);
    const [who, sub] = [await person(bench, plain), subject()];
    const unseen = await backNew(bench, facebook(sub, who.email), row);
    const to = linkStart(page, "facebook");
    await away(bench, `the other company, ${door}`, "verified_email_required", unseen, { door, to });
    const link = await backNew(bench, facebook(sub, who.email), { ...row, journey: "link" }, who.headers);
    await lets(bench, `linking the other company, ${door}`, link, { ...theirs(who), door });
    await recorded(bench, `linking the other company, ${door}`, who.user, linking);
    await lets(bench, `signing in there, ${door}`, await backNew(bench, facebook(sub), row), { ...theirs(who), door });
    // The same name is somebody else at each company.
    const same = await backNew(bench, google(sub, nobodys()));
    await away(bench, `the same name elsewhere, ${door}`, "registration_admission_required", same, { door });
    const swapped = back(bench, await sent(bench), facebook(sub), {}, "facebook");
    await away(bench, `the state of one at the other, ${door}`, "invalid_state", swapped, { door });
    const staff = { ...row, journey: "admin", return_to: "/catalog" };
    const ask = await backNew(bench, facebook(sub, who.email), staff);
    await away(bench, `the admin site by the other, ${door}`, "invalid_state", ask, { door, at: "/access/sign-in" });
  }
  await bench.admit();
}

const used = updating("identity_social_login_states", "NEW.consumed_at IS NOT NULL");
const mirrored = keeping("auth_identity_accounts");
const [link, claim, verified, claimed] = [
  "user.social-login-linked",
  "social-login-ownership.claimed",
  `user.${confirmed}`,
  "registration-operation.claimed",
].map(identityEvent) as [Loss[2], Loss[2], Loss[2], Loss[2]];

/** As with a code, but most of what fails here is told to the browser. */
async function lose(
  bench: Bench,
  [name, context, dies, isStored, fails]: Loss,
  ask: Parameters<typeof strike>[3],
  status = 302,
) {
  const undo = fails && (await trap(bench.databases.on("typescript", context), true, fails));
  await bench.compare.alone(`${name}, on the other side`, "typescript", ask, "front", status);
  await undo?.();
  await strike(bench, context, name, ask, dies, isStored);
}

/** The host dies at each step, and whoever comes back anew goes on from there. */
export async function lostLogins(bench: Bench) {
  const who = await person(bench, plain);
  const state = await sent(bench);
  const said = google(subject(), who.email);
  await lose(bench, ["before a state is used up", "auth", used, false, used], back(bench, state, said), 500);
  await lets(bench, "before a state is used up, again", back(bench, state, said), theirs(who));

  for (const [loss, status] of [
    [["before the proof of a company is stored", "auth", keeping(proofs), false, keeping(proofs)], 302],
    [["before a login is claimed", "identity", claim, false, claim], 302],
    [["before a login is linked", "identity", link, false, link], 302],
    [["before the address of a login is confirmed", "identity", verified, false, verified], 302],
    [["before they are signed in by a company", "auth", inserted, false, inserted], 500],
  ] as const satisfies readonly (readonly [Loss, number])[]) {
    const [name] = loss;
    const who = await person(bench, unproven);
    const [said, state] = [google(subject(), who.email), await sent(bench)];
    await lose(bench, loss, back(bench, state, said), status);
    await away(bench, `${name}, the same state`, "invalid_state", back(bench, state, said));
    await lets(bench, `${name}, the next one`, await backNew(bench, said), { ...theirs(who), to: details });
    await recorded(bench, `${name}, the next one`, who.user, [noPasskeys, ...linking, confirmed]);
    await lets(bench, `${name}, and one more`, await backNew(bench, said), theirs(who));
  }
  const last: Loss = [
    "before a browser is sent on",
    "auth",
    committing(keeping("identity_session_tokens")),
    true,
    null,
  ];
  const untold = await person(bench, unproven);
  const login = google(subject(), untold.email);
  await lose(bench, last, await backNew(bench, login));
  await lets(bench, `${last[0]}, the next one`, await backNew(bench, login), theirs(untold));

  // Whoever is new is found by the address as long as no login is linked.
  for (const [loss, status, left] of [
    [["before somebody new by a company is stored", "identity", claimed, false, claimed], 500, 0],
    [["before their first login is linked", "identity", link, false, link], 302, 3],
    [["before Auth knows of them by a company", "auth", mirrored, false, mirrored], 500, 3],
    [["before their first sign-in by a company", "auth", inserted, false, inserted], 500, 3],
  ] as const satisfies readonly (readonly [Loss, number, number])[]) {
    // A host that died starts as it was set up at first.
    await bench.admit({ mode: "open" });
    const [name] = loss;
    const [email, sub] = [nobodys(), subject()];
    await lose(bench, loss, await backNew(bench, google(sub, email)), status);
    await made(bench, name, email, left);
    await bench.admit({ mode: "open" });
    // One that is linked is of somebody Auth has not read of yet.
    const next = google(status === 500 && left > 0 ? subject() : sub, email);
    // One whose first login was not linked is somebody who proves an address that was there.
    const to = status === 302 ? details : page;
    await lets(bench, `${name}, the next one`, await backNew(bench, next), { to, isNew: true });
    await made(bench, `${name}, the next one`, email, 3);
  }
  await bench.admit();
}

/** Only a host that is told the secret of a company can ask it. */
export async function withoutASecret(bench: Bench) {
  const { compare, at } = bench;
  await bench.restart({ GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET: "" });
  const relay = { relayed: true, hashOf } as const;
  await compare.same("leaving without a secret", 302, at("/social/google/start", "nobody"), relay);
  const who = await person(bench, plain);
  const state = await sent(bench);
  const ask = back(bench, state, google(subject(), who.email));
  const { native } = await compare.same("coming back without a secret", 302, ask, relay);
  compare.note("coming back without a secret", native.headers.location === page ? null : "goes elsewhere");
  await compare.same("whose logins are taken without a secret", 200, at("/social/providers", "nobody"));
  await bench.restart();
}

/** What both kept of all that, and that none of it is in what the native host tells others. */
export async function storedLogins({ compare, databases, hosts }: Bench) {
  const all = (table: string, order: string) => `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
  const events = `SELECT (to_jsonb(row) - 'event_id' - 'span_id' - 'parent_span_id')::text AS row
    FROM event_store_events row
    WHERE event_type = 'identity.user.social-login-linked' OR event_type LIKE 'identity.social-login-ownership.%'
    ORDER BY global_position`;
  for (const [name, context, sql, least] of [
    ["what they left with", "auth", all("identity_social_login_states", "created_at, state_hash"), 100],
    ["logins and whose they are", "identity", events, 100],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(name, rows >= least ? null : `are ${rows}`);
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const) {
    for (const secret of ["by-company", "Company ", "social_0", "/callback?", "offline"])
      compare.note(name, text.includes(secret) ? `hold ${secret}` : null);
    compare.note(name, /\b(?:session|acct|social)_[0-9a-f]{36}\b/u.test(text) ? "hold what lets somebody in" : null);
  }
}

/** Many at once, half of them at either host. */
export async function rushOfLogins(bench: Bench) {
  const { compare, databases } = bench;
  const letInBy = (answers: readonly Answer[]) =>
    answers.filter((answer) => secretIn(answer)?.startsWith("session_")).length;
  const once = back(bench, await sent(bench), google(subject(), (await person(bench, plain)).email));
  const eight = Array.from({ length: 8 }, () => once);
  const taken = letInBy(await atOnce(bench, "one state, many times", [302], eight));
  compare.note("one state, many times", taken === 1 ? null : `lets in ${taken}`);

  // One login becomes that of one person.
  const [one, two] = [await person(bench, plain), await person(bench, plain)];
  const sub = subject();
  const said = google(sub, "shared@example.test", { email_verified: false });
  const both = [one, one, two, two, one, one, two, two];
  const linkers = both.map(({ headers }) => backNew(bench, said, { journey: "link" }, headers));
  const linkedBy = letInBy(await atOnce(bench, "one login, many times", [302], await Promise.all(linkers)));
  compare.note("one login, many times", linkedBy > 0 ? null : "is nobody's");
  const sql = `SELECT count(DISTINCT stream_id) AS owners FROM event_store_events
    WHERE event_type = 'identity.user.social-login-linked' AND payload->>'providerSubject' = $1`;
  const { rows } = await databases.on("native", "identity").query<{ owners: string }>(sql, [sub]);
  compare.note("one login, many times", rows[0]?.owners === "1" ? null : `is that of ${rows[0]?.owners}`);
  const after = await compare.alone("one login, once more", "native", await backNew(bench, said), "front", 302);
  compare.note("one login, once more", letInBy([after]) === 1 ? null : "lets nobody in");

  await bench.admit({ mode: "open" });
  const email = nobodys();
  const joining = await Promise.all(Array.from({ length: 4 }, () => backNew(bench, google(subject(), email))));
  const joined = await atOnce(bench, "one registration by logins", [302, 409, 500], joining);
  compare.note("one registration by logins", letInBy(joined) > 0 ? null : "lets nobody in");
  const more = await backNew(bench, google(subject(), email));
  const last = await compare.alone("one registration by logins, once more", "native", more, "front", 302);
  compare.note("one registration by logins, once more", letInBy([last]) === 1 ? null : "lets nobody in");
  await made(bench, "one registration by logins", email, 3);
  await bench.admit();
}
