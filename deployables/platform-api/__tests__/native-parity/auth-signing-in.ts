import { createHash } from "node:crypto";
import { AUTH_SESSION_COOKIE_NAME } from "@chase-sets/auth-context";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { current } from "./auth-reads";
import { kept, person, token, type Name, type Waits } from "./auth-who-signs-in";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import { readable, type Answer, type Answers, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";

const doors = ["front", "back"] as const satisfies readonly Door[];
const signIn = "/password-sign-in";
const resolve = "/account-selection/resolve";
const complete = "/account-selection/complete";
const started = "auth.session.started";

let places = 0;
/** Somewhere nobody has asked from yet, because tries are counted by where they come from. */
export const elsewhere = (): Readonly<Record<string, string>> => ({
  "x-forwarded-for": `2001:db8:4a::${(places += 1).toString(16)}`,
});
export const post = ({ at }: Bench, path: string, body: unknown, by: CallerName = "nobody", headers = elsewhere()) =>
  at(path, by, { method: "POST", body, headers });
const withPassword = (bench: Bench, name: Name, more: object = {}, by?: CallerName) =>
  post(bench, signIn, { email: person[name].email, password: person[name].password, ...more }, by);

const issued = /\b(session|acct|guest|claim(?:-continuation)?)_[0-9a-f]{36}\b/gu;
export const isIssued = (text: string) => text.search(issued) >= 0;
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** What lets somebody in is another on each side, and is compared by what the tables keep of it. */
export const lettingIn = {
  hashOf: ({ text }: Answer) => {
    const [secret] = text.match(issued) ?? [];
    return secret ? digest(secret) : null;
  },
  told: ({ text }: Answer) => readable(text.replaceAll(issued, (secret, kind) => `${kind} ${digest(secret)}`)),
};
type Started = Readonly<{ type: string; sessionId: string; sessionToken: string; session: { account_id: string } }>;
type Chosen = Readonly<{ type: string; selectionToken: string; memberships: readonly { accountId: string }[] }>;

/** Both answer 200, and nobody else can guess what they were given. */
export async function given(bench: Bench, name: string, type: string, ask: AskOf, door: Door = "front") {
  const { compare } = bench;
  const answers = await compare.same(name, 200, ask, { door, ...lettingIn });
  for (const side of sides) {
    const { text } = answers[side];
    const isGiven = text.includes(`"type":"${type}"`) && text.match(issued)?.length === 1;
    compare.note(name, isGiven ? null : `gives something else on ${side}`);
  }
  return answers;
}

/** What each side was given lets its owner in at either host of it. */
async function letsIn(bench: Bench, name: string, answers: Answers) {
  const cookie = (side: Side) => `${AUTH_SESSION_COOKIE_NAME}=${answers[side].json<Started>().sessionToken}`;
  for (const door of doors)
    await bench.compare.same(
      `${name}, let in at the ${door}`,
      200,
      (side) => bench.at(current, "nobody", { headers: { cookie: cookie(side) } }),
      { door },
    );
}

export async function session(bench: Bench, name: string, ask: AskOf, account: string, door: Door = "front") {
  const answers = await given(bench, name, "session-started", ask, door);
  const is = ({ status, text }: Answer) => status === 200 && text.includes(`"account_id":"${account}"`);
  const areGiven = is(answers.native) && is(answers.typescript);
  bench.compare.note(name, areGiven ? null : "is for another account");
  if (areGiven) await letsIn(bench, name, answers);
  return answers;
}

/** Refused in the same words, with nothing given. */
export async function refused(
  bench: Bench,
  name: string,
  status: number,
  word: string,
  ask: AskOf,
  door: Door = "front",
) {
  const { native, typescript } = await bench.compare.same(name, status, ask, {
    door,
    told: ({ text }) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0")),
  });
  bench.compare.note(name, native.text.includes(word) ? null : `is ${native.text.slice(0, 200)}`);
  bench.compare.note(name, isIssued(native.text + typescript.text) ? "gives something" : null);
}

/** Which count is full. */
const who = `"surface":"auth.sign-in.identifier-failures"`;
const from = `"surface":"auth.sign-in.ip-failures"`;
const wrong = "Invalid email or password.";
const ended = `"code":"sign_in_ended"`;
const failed = `"error"`;
const over = "Account selection is invalid or has expired.";
const denied = "Account selection could not be completed.";

type Count = readonly [all: number | "any", over: number, letIn: number];
/**
 * How many sign-ins of theirs there are, how many of those are over, and how many a token was kept of. Of any number,
 * how many are not over.
 */
export async function counted({ compare, databases }: Bench, title: string, name: Name, wanted: Count) {
  const { rows } = await databases.on("native", "auth").query<{ all: string; over: string; let_in: string }>(
    `SELECT count(*) AS all,
        count(*) FILTER (WHERE EXISTS (SELECT FROM event_store_events later
          WHERE later.stream_id = first.stream_id AND later.event_type = 'auth.session.revoked')) AS over,
        count(tokens.session_id) AS let_in
      FROM event_store_events first
      LEFT JOIN identity_session_tokens tokens ON tokens.session_id = first.payload->>'sessionId'
      WHERE event_type = $1 AND payload->>'userId' = $2`,
    [started, person[name].user],
  );
  const { all, over: ends, let_in } = rows[0]!;
  const found = (wanted[0] === "any" ? ["any", Number(all) - Number(ends), let_in] : [all, ends, let_in]).join();
  compare.note(title, found === wanted.join() ? null : `left ${found}, not ${wanted.join()}`);
}

export async function byPassword(bench: Bench) {
  const { plain, several } = person;
  const own = accounts.owner;
  await session(bench, "the right password", withPassword(bench, "plain"), own);
  await session(bench, "the right password, behind", withPassword(bench, "plain"), own, "back");
  const written = { email: `  ${plain.email.toUpperCase()}\u00a0` };
  await session(bench, "an address written otherwise", withPassword(bench, "plain", written), own);
  // Whoever is somebody already is named by what is stored.
  for (const by of ["owner", "stranger", "agent", "checkout guest", "expired session", "superseded session"] as const)
    await session(bench, `signing in as the ${by}`, withPassword(bench, "plain", {}, by), own);

  // The same words, whatever is wrong.
  const email = "nobody-signs-in@example.test";
  const passwordOf = (name: Name) => ({ email: person[name].email, password: person[name].password });
  for (const [name, body] of [
    ["another password", { email: plain.email, password: several.password }],
    ["a password with a space", { email: plain.email, password: `${plain.password} ` }],
    ["no password", { email: plain.email }],
    ["an address nobody has", { email, password: plain.password }],
    ["an address that is part of one", { email: plain.email.slice(1), password: plain.password }],
    ["somebody without a password", { ...passwordOf("without a password"), password: "" }],
    ["somebody Auth has no row of", passwordOf("without a row")],
    ["a password nobody can read", passwordOf("unreadable")],
    ["a wrong password of somebody suspended", { ...passwordOf("suspended"), password: "x" }],
    ["a wrong password that was set aside", { ...passwordOf("set aside"), password: "x" }],
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", "7"],
    ["numbers", { email: 7, password: 7 }],
    ["lists", { email: [email], password: [null] }],
    ["an object", { email: { of: 1 }, password: { of: 1 } }],
    ["nulls", { email: "null", password: null }],
  ] as const)
    await refused(bench, name, 401, wrong, post(bench, signIn, body));
  // Whoever gives no address is one and the same, and four of those above did.
  await refused(bench, "the last of nobody", 401, wrong, post(bench, signIn, { email: " " }));
  await refused(bench, "one more of nobody", 429, who, post(bench, signIn, {}));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
  ] as const)
    await refused(bench, name, 500, failed, post(bench, signIn, body));
  await counted(bench, "what is wrong", "plain", [9, 0, 9]);

  for (const [name, code] of [
    ["suspended", "user_unavailable"],
    ["set aside", "password_needs_confirmation"],
    ["set aside and suspended", "user_unavailable"],
  ] as const) {
    await refused(bench, `somebody ${name}`, 403, `"code":"${code}"`, withPassword(bench, name));
    await counted(bench, `somebody ${name}`, name, [0, 0, 0]);
  }
  await refused(bench, "somebody without an account", 500, failed, withPassword(bench, "without an account"));

  // Every kind of caller, without a token to choose with.
  await everyCaller(bench, "nothing", [
    ["POST", resolve, 401],
    ["POST", complete, 401],
  ]);
}

/** One that was hashed in an older way is replaced, and is right at either host after it. */
export async function hashedAnew(bench: Bench) {
  const { compare, databases } = bench;
  const stored = (name: Name) =>
    Promise.all(
      sides.map(async (side) => {
        const sql = "SELECT secret_hash FROM identity_password_credentials WHERE user_id = $1";
        const { rows } = await databases.on(side, "auth").query<{ secret_hash: string }>(sql, [person[name].user]);
        return rows[0]!.secret_hash;
      }),
    );
  const now = /^scrypt\$N=32768,r=8,p=1\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{86}==$/u;
  for (const [name, more] of [
    ["digest", {}],
    ["cheaper", { accountId: accounts.owner }],
  ] as const) {
    const before = await stored(name);
    await refused(bench, `${name}, a wrong one`, 401, wrong, withPassword(bench, name, { password: "x" }));
    compare.note(`${name}, a wrong one`, String(await stored(name)) === String(before) ? null : "is hashed anew");
    // A password may come as a number, and is the text of it.
    const password = name === "digest" ? { password: Number(person[name].password) } : {};
    await session(bench, name, withPassword(bench, name, { ...more, ...password }), accounts.owner);
    const after = await stored(name);
    // Each side goes on with what the other one made.
    for (const [n, side] of sides.entries()) {
      compare.note(`${name} on ${side}`, now.test(after[n]!) ? null : "is not hashed as the others are");
      const swap = "UPDATE identity_password_credentials SET secret_hash = $2 WHERE user_id = $1";
      await databases.on(side, "auth").query(swap, [person[name].user, after[1 - n]!]);
    }
    for (const door of doors)
      await session(bench, `${name}, by the other, ${door}`, withPassword(bench, name, more), accounts.owner, door);
    await refused(bench, `${name}, still a wrong one`, 401, wrong, withPassword(bench, name, { password: "x" }));
  }
  const plain = await stored("plain");
  await session(bench, "one that is as it should be", withPassword(bench, "plain"), accounts.owner);
  compare.note(
    "one that is as it should be",
    String(await stored("plain")) === String(plain) ? null : "is hashed anew",
  );
}

/** An account is named, or chosen once with what was given for it. */
export async function whichAccount(bench: Bench) {
  const { compare } = bench;
  const { owner, stranger, platform } = accounts;
  const named = (accountId: unknown) => withPassword(bench, "several", { accountId });
  await session(bench, "one of two", named(stranger), stranger);
  await session(bench, "the other of two", named(owner), owner);
  await session(bench, "the only one, named", withPassword(bench, "plain", { accountId: owner }), owner);
  // An empty name is a name, so there is something to choose.
  const unnamed = withPassword(bench, "plain", { accountId: "" });
  await given(bench, "the only one, not named", "account-selection-required", unnamed);
  for (const [name, account] of [
    ["nobody's", platform],
    ["one that is suspended", accounts.suspended],
    ["one they left", accounts.recovery],
    ["a word", "acc"],
  ] as const)
    await refused(bench, `${name} is named`, 500, failed, named(account));
  const another = withPassword(bench, "plain", { accountId: stranger });
  await refused(bench, "another than the only one is named", 500, failed, another);
  await counted(bench, "naming one that is not theirs", "several", [2, 0, 2]);

  const choosing = (path: string, selectionToken: unknown, more: object = {}) =>
    post(bench, path, { selectionToken, ...more });
  for (const [n, accountId] of ["", 7, null].entries()) {
    const answers = await given(bench, "none of two is named", "account-selection-required", named(accountId));
    const offered = answers.native.json<Chosen>().memberships.map((one) => one.accountId);
    compare.note("none of two is named", String(offered) === `${stranger},${owner}` ? null : "offers others");
    const own =
      (path: string, more: object = {}) =>
      (side: Side): Ask =>
        choosing(path, answers[side].json<Chosen>().selectionToken, more);
    // One host gives the choice and either takes it.
    const door = doors[n % 2]!;
    for (const at of doors) await compare.same(`the choices, ${at}`, 200, own(resolve), { door: at });
    await session(bench, `chosen, ${door}`, own(complete, { accountId: owner }), owner, door);
    for (const at of doors) {
      await refused(bench, `chosen again, ${at}`, 401, over, own(complete, { accountId: owner }), at);
      await refused(bench, `looked at again, ${at}`, 401, over, own(resolve), at);
    }
  }

  const look = (name: Waits) => choosing(resolve, token[name]);
  const choose = (name: Waits, accountId?: unknown) => choosing(complete, token[name], { accountId });
  for (const path of [resolve, complete]) {
    for (const [name, one] of [
      ["one that ran out", token["run out"]],
      ["one that is used up", token["used up"]],
      ["one in capitals", token["for either"].toUpperCase()],
      ["one with a space", `${token["for either"]} `],
      ["an empty one", ""],
      ["a number", 7],
      ["nothing", undefined],
      ["a list", [null]],
    ] as const)
      await refused(bench, `${name} on ${path}`, 401, over, choosing(path, one, { accountId: owner }));
    for (const body of ["{", "", "null"])
      await refused(bench, `${body} on ${path}`, 500, failed, post(bench, path, body));
  }

  await compare.same("every role has its name", 200, look("of many roles"));
  await session(bench, "a role that may do nothing", choose("of many roles", stranger), stranger);
  await session(bench, "for either", choose("for either", stranger), stranger);
  await session(bench, "by a code", choose("for one that is named", owner), owner);
  await refused(bench, "in a way nobody knows", 500, failed, choose("in a way nobody knows", owner));
  await refused(bench, "one that is not theirs", 500, failed, choose("for none that is theirs", platform));
  await session(bench, "theirs after it", choose("for none that is theirs", owner), owner);
  await refused(bench, "used up by theirs", 401, over, choose("for none that is theirs", owner));
  await refused(bench, "none again", 400, denied, choose("for neither"));
  await refused(bench, "used up by none", 401, over, choose("for neither", owner));
  await compare.same("the choices of somebody suspended", 200, look("of a suspended person"));
  for (const time of ["", ", again"])
    await refused(
      bench,
      `chosen by somebody suspended${time}`,
      403,
      "user_unavailable",
      choose("of a suspended person"),
    );
  await compare.same("the choices of somebody without a row", 200, look("of a person without a row"));
  await session(bench, "chosen by somebody without a row", choose("of a person without a row"), owner);
  await compare.same("the choices of somebody without an account", 200, look("of nobody's"));
  await refused(bench, "chosen by somebody without an account", 500, failed, choose("of nobody's"));

  // Where the sign-in is for a page of the admin site, whoever may not see it is told nothing of it.
  const leads = async (name: Waits, to: string) => {
    const choices = await compare.same(`${name}, the choices`, 200, look(name));
    compare.note(name, choices.native.text.includes(platform) ? null : "leaves no choice");
    const done = await session(bench, name, choose(name, platform), platform);
    compare.note(name, done.native.json<{ returnTo?: string }>().returnTo === to ? null : "leads elsewhere");
  };
  await leads("for the web", "/catalog?view=1#top");
  await leads("for the pilot", "/access/accounts/x");
  await leads("for a page of old", "/support/requests/x");
  await compare.same("the choices for a page", 200, look("for a page and no account"));
  await refused(bench, "none for a page", 403, denied, choose("for a page and no account"));
  await leads("for a page and no account", "/catalog");
  await compare.same("the choices for the start", 200, look("for a page not open to it"));
  await refused(bench, "one the page is not open to", 403, denied, choose("for a page not open to it", owner));
  for (const name of [
    "for a page by a password",
    "for a page of another policy",
    "for no page",
    "for a page, and left",
    "for a page open to nobody there",
  ] as const) {
    await refused(bench, `${name}, looked at`, 403, denied, look(name));
    await refused(bench, name, 403, denied, choose(name, platform));
    await refused(bench, `${name}, again`, 403, denied, choose(name, platform));
  }
  await counted(bench, "staff who may not", "staff", [4, 0, 4]);
}

/** Changes something as soon as what somebody is given is kept, on both sides. */
export async function meanwhile(
  { databases }: Bench,
  table: string,
  statement: string,
  during: () => Promise<unknown>,
) {
  const pools = sides.map((side) => databases.on(side, "auth"));
  for (const pool of pools)
    await pool.query(`
      CREATE FUNCTION parity_meanwhile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        ${statement};
        RETURN NULL;
      END $$;
      CREATE TRIGGER parity_meanwhile AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION parity_meanwhile()`);
  await during();
  for (const pool of pools)
    await pool.query(`DROP TRIGGER parity_meanwhile ON ${table}; DROP FUNCTION parity_meanwhile()`);
}

/** Ends every sign-in a person has. */
async function advance({ databases }: Bench, name: Name, sessionGeneration: number, on: readonly Side[] = sides) {
  const { user } = person[name];
  const context = { tenantId: "tnt_identity", audit: { performedByUserId: user, forAccountId: accounts.owner } };
  for (const side of on)
    await createPostgresEventStore({ pool: databases.on(side, "auth") }).appendToStream({
      streamId: `auth.user-session-authority-${user}`,
      expectedVersion: "any",
      context: context as never,
      events: [
        { eventType: "auth.user-session-authority.generation-advanced", payload: { userId: user, sessionGeneration } },
      ],
    });
}

/** Changes the password of a person. */
const secret = (name: Name, change: string) =>
  `UPDATE identity_password_credentials SET ${change} WHERE user_id = '${person[name].user}'`;

/** What a sign-in rests on ends before it is given. */
export async function endedMeanwhile(bench: Bench) {
  const { compare, databases } = bench;
  const { owner } = accounts;
  await session(bench, "proven before", withPassword(bench, "proven before"), owner);
  await session(bench, "proven, ending nothing", withPassword(bench, "proven since, ending nothing"), owner);
  await refused(bench, "proven since", 401, ended, withPassword(bench, "proven since"));
  await counted(bench, "proven since", "proven since", [1, 1, 0]);
  const both = "proven since, with several";
  await refused(bench, both, 401, ended, withPassword(bench, both));
  const one = post(bench, complete, { selectionToken: token["from before a proof"], accountId: owner });
  await refused(bench, "chosen before a proof", 401, ended, one);
  await counted(bench, "chosen before a proof", both, [1, 1, 0]);
  const late = "chooses too late";
  const voided = `UPDATE identity_account_selection_tokens SET consumed_at = now() WHERE user_id = '${person[late].user}'`;
  await meanwhile(bench, "event_store_events", voided, () =>
    refused(
      bench,
      late,
      401,
      ended,
      post(bench, complete, { selectionToken: token["ends meanwhile"], accountId: owner }),
    ),
  );
  await counted(bench, late, late, [1, 1, 0]);

  const tokens = "identity_session_tokens";
  const other = `secret_hash = '${kept("another one")}'`;
  for (const [name, change] of [
    ["changes to another", other],
    ["sets aside meanwhile", "set_aside_at = '2026-12-01'"],
  ] as const) {
    await meanwhile(bench, tokens, secret(name, change), () =>
      refused(bench, name, 401, wrong, withPassword(bench, name)),
    );
    await counted(bench, name, name, [1, 1, 1]);
  }
  const same = "changes to the same";
  await meanwhile(bench, tokens, secret(same, `secret_hash = '${kept(person[same].password)}'`), () =>
    session(bench, same, withPassword(bench, same), owner),
  );
  const many = "changes to another, with several";
  await meanwhile(bench, "identity_account_selection_tokens", secret(many, other), () =>
    refused(bench, many, 401, wrong, withPassword(bench, many)),
  );
  const left = "SELECT count(*) FROM identity_account_selection_tokens WHERE user_id = $1 AND consumed_at IS NULL";
  const { rows } = await databases.on("native", "auth").query<{ count: string }>(left, [person[many].user]);
  compare.note(many, rows[0]!.count === "0" ? null : "leaves something to choose with");

  // In the generation that is the current one.
  const later = "in a later generation";
  for (const generation of [1, 7]) {
    await advance(bench, later, generation);
    await session(bench, `in generation ${generation}`, withPassword(bench, later), owner);
  }
}

/** Five that went wrong are the last of a person, and of a place, for a while. */
export async function tooMany(bench: Bench) {
  const { compare, databases } = bench;
  const { plain, "tries often": often } = person;
  const { owner } = accounts;
  const tries = (body: object, headers = elsewhere()) => post(bench, signIn, body, "nobody", headers);
  const { email, password } = often;
  for (let n = 0; n < 5; n += 1) {
    const written = n % 2 ? email.toUpperCase() : ` ${email}`;
    await refused(bench, `try ${n} of a person`, 401, wrong, tries({ email: written, password: "x" }));
    if (n < 4) await session(bench, `right after try ${n}`, tries({ email, password }), owner);
  }
  await refused(bench, "the right password after five", 429, who, tries({ email, password }));
  await refused(bench, "a wrong password after five", 429, who, tries({ email, password: "x" }));
  await session(bench, "somebody else after five", withPassword(bench, "plain"), owner);

  const near = { "x-forwarded-for": "2001:db8:4b::1, 10.0.0.1" };
  for (let n = 0; n < 5; n += 1)
    await refused(bench, `try ${n} of a place`, 401, wrong, tries({ email: `nobody-${n}@example.test` }, near));
  const right = { email: plain.email, password: plain.password };
  await refused(bench, "somebody else of the place", 429, from, tries(right, near));
  await refused(bench, "both are full", 429, who, tries({ email }, near));
  await refused(bench, "no JSON of a full place", 500, failed, post(bench, signIn, "{", "nobody", near));
  await session(bench, "the same person elsewhere", tries(right), owner);

  // One limit for both hosts: a try at either is the next one of the same count.
  const shared = (n: number) =>
    post(bench, signIn, { email: "nobody-at-both@example.test", password: "x" }, "nobody", {
      "x-forwarded-for": `2001:db8:4c::${n + 1}`,
    });
  for (let n = 0; n < 5; n += 1)
    await compare.alone("a try at one of two hosts", "native", shared(n), doors[n % 2]!, 401);
  for (const [n, door] of doors.entries())
    await compare.alone(`a sixth try at the ${door}`, "native", shared(5 + n), door, 429);

  // A password nobody can read is neither right nor wrong.
  for (let n = 0; n < 6; n += 1)
    await refused(
      bench,
      "no text for a password",
      500,
      failed,
      tries({ email: plain.email, password: { toString: 1 } }),
    );
  await session(bench, "the same person after that", tries(right), owner);

  const keys = [
    ["identifier", `email:${email}`],
    ["identifier", `email:${plain.email}`],
    ["ip", "2001:db8:4b::1"],
  ].map(([of, key]) => `'auth.sign-in.${of}-failures:${digest(key!)}'`);
  const kept = await compare.rows(
    "tries that are kept",
    (side) => databases.on(side, "auth"),
    `SELECT limit_key || ' ' || attempts || ' ' || (resets_at BETWEEN now() + interval '1 minute' AND now() + interval '5 minutes') AS row
      FROM auth_attempt_counts WHERE limit_key IN (${keys.join(", ")}) ORDER BY limit_key`,
  );
  compare.note("tries that are kept", kept === keys.length ? null : `are ${kept}`);

  // What is refused for another reason is not counted.
  for (let n = 0; n < 6; n += 1)
    await refused(bench, "suspended, time and again", 403, "user_unavailable", withPassword(bench, "suspended"));
}

export const inserted: Caught = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${started}'`,
};
export const keeping = (table: string): Caught => ({ table, on: `BEFORE INSERT ON ${table}`, when: "true" });
/** The commit itself, once all is written. */
export const committing = (write: Caught): Caught => ({
  ...write,
  kind: "CONSTRAINT",
  on: `AFTER INSERT ON ${write.table} DEFERRABLE INITIALLY DEFERRED`,
});

/** The host dies while it signs somebody in, and whoever got no answer signs in again. */
export async function lostSignIns(bench: Bench) {
  const { compare, databases } = bench;
  const tokens = keeping("identity_session_tokens");
  const choices = keeping("identity_account_selection_tokens");
  const typescript = databases.on("typescript", "auth");
  // Where the native host dies, whether that is stored, and the write that fails to leave as much on the other side.
  for (const [name, dies, isStored, fails, left] of [
    ["crash event", inserted, false, inserted, [0, 0, 0]],
    ["crash commit", committing(inserted), true, tokens, [1, 0, 0]],
    ["crash token", committing(tokens), true, null, [1, 0, 1]],
    ["crash choice", choices, false, choices, [0, 0, 0]],
  ] as const) {
    const ask = withPassword(bench, name);
    const undo = fails && (await trap(typescript, true, fails));
    await compare.alone(`${name} on the other side`, "typescript", ask, "front", fails ? 500 : 200);
    await undo?.();
    await strike(bench, "auth", name, ask, dies, isStored);
    await counted(bench, `${name}, lost`, name, left);
    if (name !== "crash choice") await session(bench, `${name}, again`, withPassword(bench, name), accounts.owner);
  }
  // A choice is used up where what it leads to is kept, and can be made again where it is not.
  let all = 0;
  for (const [name, dies, isStored, fails] of [
    ["once it is lost", inserted, false, inserted],
    ["once its sign-in is lost", tokens, false, tokens],
    ["once its answer is lost", committing(tokens), true, null],
  ] as const) {
    const ask = post(bench, complete, { selectionToken: token[name], accountId: accounts.owner });
    const undo = fails && (await trap(typescript, true, fails));
    await compare.alone(`${name} on the other side`, "typescript", ask, "front", fails ? 500 : 200);
    await undo?.();
    await strike(bench, "auth", name, ask, dies, isStored);
    if (isStored) await refused(bench, `${name}, again`, 401, over, ask);
    else await session(bench, `${name}, again`, ask, accounts.owner);
    all += name === "once its sign-in is lost" ? 2 : 1;
    await counted(bench, name, "crash choice", [all, 0, all > 1 ? all - 1 : 1]);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function rushToSignIn(bench: Bench) {
  const { compare, databases } = bench;
  const many = <T>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, n) => make(n));
  const how = (answers: readonly Answer[], status: number) => answers.filter((one) => one.status === status).length;
  const { owner, stranger } = accounts;

  const once = many(12, (n) =>
    post(bench, complete, { selectionToken: token["asked for by many"], accountId: n % 4 < 2 ? owner : stranger }),
  );
  const taken = how(await atOnce(bench, "one choice, many times", [200, 401], once), 200);
  compare.note("one choice, many times", taken === 1 ? null : `was taken ${taken} times`);
  // Whoever was too late had begun a sign-in, which is over.
  await counted(bench, "one choice, many times", "race of choices", ["any", 1, 1]);

  const right = many(12, () => withPassword(bench, "race of one"));
  // While five are looked at, nobody else is.
  const letIn = how(await atOnce(bench, "many sign-ins of one", [200, 429, 503], right), 200);
  compare.note("many sign-ins of one", letIn > 0 ? null : "none came through");
  await counted(bench, "many sign-ins of one", "race of one", [letIn, 0, letIn]);

  // Each is counted before any is answered, whichever host it is at.
  const { email } = person["race of tries"];
  const tries = many(12, () => post(bench, signIn, { email, password: "x" }));
  const tried = await Promise.all(tries.map((ask, n) => compare.alone("many tries", "native", ask, doors[n % 2])));
  const told = `${how(tried, 401)} and ${how(tried, 429)}`;
  compare.note("many tries at once", told === "5 and 7" ? null : `are ${told}`);

  // A sign-in belongs to the generation in which it is stored, however close the next one is.
  const name = "race of generations";
  const beside = atOnce(
    bench,
    "beside a revocation",
    [200, 409, 429, 503],
    many(16, () => withPassword(bench, name)),
  );
  for (const generation of many(5, (n) => n + 1)) {
    await advance(bench, name, generation, ["native"]);
    await new Promise((resume) => setTimeout(resume, 60));
  }
  await beside;
  const { rows } = await databases.on("native", "auth").query<{ astray: string; stored: string }>(
    `SELECT count(*) AS stored, count(*) FILTER (WHERE (payload->>'sessionGeneration')::int <> (
        SELECT count(*) FROM event_store_events advanced
        WHERE advanced.stream_id = 'auth.user-session-authority-' || $2
          AND advanced.global_position < first.global_position)) AS astray
      FROM event_store_events first WHERE event_type = $1 AND payload->>'userId' = $2`,
    [started, person[name].user],
  );
  const { astray, stored } = rows[0]!;
  compare.note("beside a revocation", astray === "0" && stored !== "0" ? null : `${astray} of ${stored} are astray`);
}
