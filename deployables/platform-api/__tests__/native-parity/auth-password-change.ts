import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import { AUTH_SESSION_COOKIE_NAME, resolveRolePermissions } from "@chase-sets/auth-context";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { manages } from "./auth-fixtures";
import { password as path } from "./auth-reads";
import { committing, elsewhere, post, refused, session } from "./auth-signing-in";
import { kept } from "./auth-who-signs-in";
import { atOnce, type Bench } from "./bench";
import { heldStream } from "./catalog-changes";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, trap, until, type Caught } from "./collections-failures";
import type { Answer, Ask, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { tell } from "./identity-fixtures";
import { ago, day, hour } from "./times";

const doors = ["front", "back"] as const satisfies readonly Door[];
const confirming = `${path}/confirm`;
/** The hosts are asked without TLS here, so that is where a page of theirs is. */
const ours = { origin: `http://${publicHost}`, "sec-fetch-site": "same-origin" } as const;
const code = (text: string) => `"code":"${text}"`;
const incorrect = code("current_password_incorrect");
const byWhom = `"surface":"auth.password-change.user-failures"`;
const byPlace = `"surface":"auth.password-change.ip-failures"`;

export type How = Readonly<{
  /** What they sign in with: as the TypeScript keeps it, as a digest, as nothing anybody reads, or not at all. */
  has?: "digest" | "unreadable" | "none";
  /** Of the password. */
  row?: Readonly<Record<string, unknown>>;
  /** Whether they signed in long ago. */
  isLate?: true;
  /** What their own sign-in began with, unless it was the password. */
  signedInBy?: "magic-link" | "passkey" | "google";
  /** How many other sign-ins they have. */
  others?: number;
  /** Whether a choice of an account is open. */
  chooses?: true;
  /** The addresses they are reached at besides the first one, and whether each is confirmed. */
  reached?: readonly boolean[];
  hasNoAddress?: true;
  /** When they first proved an address. */
  proven?: string;
  /** Whether Identity knows that they sign in with this password, or does not know them. */
  known?: "with it" | "not at all";
  /** Whether nobody confirmed the first address. */
  isUnconfirmed?: true;
  /** How many passkeys they have. */
  passkeys?: number;
  /** Their logins with a company, as Auth has them, and as Identity was told of them. */
  links?: readonly unknown[];
  logins?: readonly JsonObject[];
}>;
export type Somebody = Readonly<{
  user: string;
  email: string;
  password: string;
  headers: Readonly<Record<string, string>>;
  others: readonly Readonly<Record<string, string>>[];
  choice: string;
  passkeys: readonly string[];
}>;

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const secretOf = () => randomBytes(18).toString("base64url");
/** A password nobody has yet. */
export const fresh = () => `Changed ${secretOf()}`;
/** None of it may be logged. */
const secrets: string[] = [];
const known: string[] = [];

/** Somebody new, the same on both sides, who has just signed in. */
export async function somebody({ databases }: Bench, how: How = {}): Promise<Somebody> {
  const n = 1_000 + known.length;
  const user = id("usr", n);
  const email = `changes-${n}@example.test`;
  const password = `Kept ${secretOf()}`;
  const hash = { digest: digest(password), unreadable: "scrypt$N=17", kept: kept(password) }[
    how.has === "digest" || how.has === "unreadable" ? how.has : "kept"
  ];
  const tokens = Array.from({ length: 1 + (how.others ?? 0) }, () => `session_${secretOf()}`);
  const choice = `acct_${randomBytes(18).toString("hex")}`;
  const passkeys = Array.from({ length: how.passkeys ?? 0 }, (_, m) => ({
    credential_id: id("pky", 10 * n + m),
    user_id: user,
    external_credential_id: secretOf(),
    label: "",
  }));
  known.push(user);
  secrets.push(email, password, choice, ...tokens, ...passkeys.map((one) => one.external_credential_id));
  const verified = { type: "email", value: email, verifiedAt: "2026-12-01T00:00:00.000Z" };
  const profile = { displayName: `Changes ${n}`, givenName: "Changes", familyName: String(n) };
  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: user, forAccountId: accounts.owner },
  } as unknown as EventStoreContext;
  const seed = async (db: PgQueryable) => {
    await insert(db, "auth_identity_users", {
      user_id: user,
      display_name: profile.displayName,
      given_name: profile.givenName,
      family_name: profile.familyName,
      primary_email: how.hasNoAddress ? null : email,
      status: "active",
      contact_methods: how.hasNoAddress ? [] : [verified],
      social_login_links: how.links ?? [],
    });
    const reached = how.hasNoAddress ? [] : [!how.isUnconfirmed, ...(how.reached ?? [])];
    for (const [m, is_verified] of reached.entries())
      await insert(db, "auth_identity_user_emails", {
        email: m === 0 ? email : `also-${m}-${email}`,
        user_id: user,
        contact_method_id: id("ctm", 10 * n + m),
        is_verified,
      });
    await insert(db, "auth_identity_user_memberships", {
      membership_id: id("mbr", n),
      user_id: user,
      account_id: accounts.owner,
      role_key: "viewer",
      role_permissions: resolveRolePermissions("viewer"),
      status: "active",
    });
    if (how.has !== "none")
      await insert(db, "identity_password_credentials", {
        credential_id: id("crd", n),
        user_id: user,
        secret_hash: hash,
        created_at: ago(day),
        updated_at: ago(day),
        ...how.row,
      });
    for (const [m, passkey] of passkeys.entries()) {
      const added = { created_at: ago((m + 1) * day), updated_at: ago((m + 1) * day) };
      await insert(db, "identity_passkey_credentials", { ...passkey, ...added, public_key: "none" });
      await insert(db, "identity_passkey_lookup", passkey);
    }
    if (how.chooses)
      await insert(db, "identity_account_selection_tokens", {
        token_id: id("cmd", n),
        user_id: user,
        authentication_method: "password",
        token_hash: digest(choice),
        expires_at: ago(-hour),
      });
    if (how.proven)
      await insert(db, "auth_first_contact_proofs", { user_id: user, proven_at: how.proven, ended_earlier: true });
  };
  for (const side of sides) {
    const db = databases.on(side, "auth");
    await seed(db);
    const { sessions } = authModule.createServices(db, {});
    for (const [m, token] of tokens.entries()) {
      const sessionId = id("ses", 10 * n + m);
      const streamId = `auth.session-${sessionId}`;
      await sessions.commandHandler({
        streamId,
        command: {
          type: "StartSession",
          sessionId,
          userId: user,
          accountId: accounts.owner,
          availableAccountIds: [accounts.owner],
          authenticationMethod: how.signedInBy ?? "password",
          expiresAt: ago(-day),
        },
        context,
      });
      await insert(db, "identity_session_tokens", {
        session_id: sessionId,
        token_hash: digest(token),
        expires_at: ago(-day),
      });
      if (how.isLate)
        await db.query("UPDATE event_store_events SET recorded_at = $2 WHERE stream_id = $1", [
          streamId,
          ago(hour / 5),
        ]);
    }
    if (how.known === "not at all") continue;
    const signsIn = [
      ["auth-method-enabled", { authMethod: "password" }],
      ["password-credential-attached", { credentialId: id("crd", n) }],
    ] as const;
    const has = passkeys.map(({ credential_id }) => ["passkey-registered", { credentialId: credential_id }] as const);
    await tell(databases.on(side, "identity"), "user", user, [
      [
        "created",
        {
          userId: user,
          ...profile,
          primaryEmail: email,
          primaryContactMethod: { contactMethodId: id("ctm", 10 * n), ...verified },
        },
      ],
      ...(how.known === "with it" ? signsIn : []),
      ...(has.length > 0 ? [["auth-method-enabled", { authMethod: "passkey" }] as const, ...has] : []),
      ...(how.logins ?? []).map((login) => ["social-login-linked", login] as const),
    ]);
  }
  const [headers, ...others] = tokens.map((token) => ({ cookie: `${AUTH_SESSION_COOKIE_NAME}=${token}` }));
  const ids = passkeys.map((one) => one.credential_id);
  return { user, email, password, headers: headers!, others, choice, passkeys: ids };
}

export type By = Pick<Somebody, "headers"> | CallerName;
/** From a page of ours, and a place nobody has asked from yet. */
export const asks = ({ at }: Bench, to: string, by: By, body: unknown, more = {}): Ask =>
  typeof by === "string"
    ? at(to, by, { method: "POST", body, headers: { ...elsewhere(), ...ours, ...more } })
    : at(to, "nobody", { method: "POST", body, headers: { ...elsewhere(), ...ours, ...by.headers, ...more } });
export const change = (bench: Bench, by: By, newPassword: unknown, currentPassword?: unknown, more = {}) => {
  if (typeof newPassword === "string") secrets.push(newPassword);
  return asks(bench, path, by, { newPassword, currentPassword }, more);
};
const confirm = (bench: Bench, by: By, password: unknown, more = {}) => asks(bench, confirming, by, { password }, more);

/** How many events somebody began with in Identity. */
export const begun = new Map<string, number>();

/** What was changed for somebody since: emails, sign-ins that ended, and events of Identity. */
export type Did = readonly [emails: number, ended: number, recorded: number];
export async function did({ compare, databases }: Bench, name: string, { user }: Somebody, wanted: Did) {
  const count = async (context: PlatformApiContextName, sql: string) => {
    const { rows } = await databases.on("native", context).query<{ count: string }>(sql, [user]);
    return Number(rows[0]!.count);
  };
  const revoked = `SELECT count(*) FROM event_store_events later JOIN event_store_events first
    ON first.stream_id = later.stream_id AND first.stream_version = 1
    WHERE later.event_type = 'auth.session.revoked' AND first.payload->>'userId' = $1`;
  const found = [
    await count("auth", `SELECT count(*) FROM notification_outbox WHERE ${ofChanges} AND ${isTo}`),
    await count("auth", revoked),
    await count(
      "identity",
      `SELECT count(*) FROM event_store_events WHERE stream_id = 'identity.user-' || $1
        AND performed_by_user_id = 'usr_identity_system' AND stream_version > ${begun.get(user) ?? 0}`,
    ),
  ];
  compare.note(name, String(found) === String(wanted) ? null : `left ${String(found)}, not ${String(wanted)}`);
}
const ofChanges = "projection_name = 'auth-sign-in-method-changed-notification-intent'";
const isTo = `EXISTS (SELECT FROM auth_identity_user_emails WHERE user_id = $1
  AND channel_json::text LIKE '%"' || email || '"%')`;

/** Stored, and so many other sign-ins ended. The new password alone lets them in, at either host. */
async function changed(bench: Bench, name: string, who: Somebody, ask: Ask, now: string, ended: number, door?: Door) {
  const { compare } = bench;
  const { native } = await compare.same(name, 200, ask, { door });
  compare.note(name, native.text === `{"endedSessionCount":${ended}}` ? null : `is ${native.text.slice(0, 200)}`);
  await compare.same(`${name}, still signed in`, 200, bench.at(path, "nobody", { headers: who.headers }));
  for (const [n, headers] of who.others.entries())
    for (const door of doors)
      await compare.same(`${name}, sign-in ${n} at the ${door}`, 401, bench.at(path, "nobody", { headers }), { door });
  const signIn = (password: string) => post(bench, "/password-sign-in", { email: who.email, password });
  for (const door of doors) await session(bench, `${name}, the new one, ${door}`, signIn(now), accounts.owner, door);
  if (now !== who.password)
    await refused(bench, `${name}, the old one`, 401, "Invalid email or password.", signIn(who.password));
}

/** Something went wrong, which the native host says with headers of its own. */
export async function fails({ compare }: Bench, name: string, ask: Ask) {
  const answers = await compare.ask(ask);
  for (const side of sides) {
    const { status, text } = answers[side];
    compare.note(name, status === 500 && text.includes(`"code":"internal_error"`) ? null : `${status} on ${side}`);
  }
}

export async function changing(bench: Bench) {
  const { compare } = bench;
  const next = fresh();
  const plain = await somebody(bench, {
    isLate: true,
    others: 2,
    chooses: true,
    known: "with it",
    reached: [true, false],
  });
  await changed(bench, "a change", plain, change(bench, plain, next, plain.password), next, 2);
  await did(bench, "a change", plain, [2, 2, 0]);
  const over = "Account selection is invalid or has expired.";
  const choose = post(bench, "/account-selection/resolve", { selectionToken: plain.choice });
  await refused(bench, "a choice from before a change", 401, over, choose);

  for (const [name, how, current, ended] of [
    ["soon after signing in, without the current one", { others: 1 }, null, 1],
    ["with an empty current one, soon after", {}, "", 0],
    ["with a current one that is a number, soon after", {}, 7, 0],
    ["the first password", { has: "none" }, undefined, 0],
    ["the first password, with a current one", { has: "none" }, "whatever", 0],
    ["one that is kept as a digest", { has: "digest", isLate: true }, "their own", 0],
    ["one that nobody can read, soon after", { has: "unreadable" }, null, 0],
    ["one that was set aside", { isLate: true, row: { set_aside_at: ago(day) } }, "their own", 0],
    ["proven before they signed in", { proven: ago(day), isLate: true }, "their own", 0],
  ] as const satisfies readonly (readonly [string, How, unknown, number])[])
    for (const door of doors) {
      const who = await somebody(bench, how);
      const now = fresh();
      const ask = change(bench, who, now, current === "their own" ? who.password : current);
      await changed(bench, `${name}, ${door}`, who, ask, now, ended, door);
    }
  const unread = await somebody(bench, { hasNoAddress: true });
  await compare.same("somebody without an address", 200, change(bench, unread, fresh()));
  await did(bench, "somebody without an address", unread, [0, 0, 2]);

  // The same request again finishes a change, for a while.
  const again = await somebody(bench, { isLate: true, others: 1 });
  const twice = fresh();
  await changed(bench, "once", again, change(bench, again, twice, again.password), twice, 1);
  await did(bench, "once", again, [1, 1, 2]);
  for (const door of doors) {
    const { native } = await compare.same(`again, ${door}`, 200, change(bench, again, twice, again.password), { door });
    // Signing in with the new one above was not from before the change, and ends all the same. Nothing applies the
    // events here, so the list still has all three each time.
    compare.note(`again, ${door}`, native.text === '{"endedSessionCount":3}' ? null : `is ${native.text}`);
  }
  await refused(bench, "again, another", 403, incorrect, change(bench, again, fresh(), again.password));
  const row = { updated_at: ago(hour) };
  const late = await somebody(bench, { isLate: true, row });
  await refused(bench, "long after", 403, incorrect, change(bench, late, late.password, "another"));
  // Marked as done long ago, and right all the same.
  await refused(
    bench,
    "the same one",
    400,
    code("new_password_unchanged"),
    change(bench, late, late.password, late.password),
  );

  // Identity refuses once everything of Auth's is stored, and another request may finish it.
  const stranger = await somebody(bench, { known: "not at all", others: 1 });
  const refusedLate = change(bench, stranger, fresh());
  await fails(bench, "somebody Identity does not know", refusedLate);
  await fails(bench, "somebody Identity does not know, again", refusedLate);
  await did(bench, "somebody Identity does not know", stranger, [2, 1, 0]);
}

export async function refusing(bench: Bench) {
  const { compare, fixture } = bench;
  const needsNew = code("new_password_required");
  const own = code("session_required");
  const late = await somebody(bench, { isLate: true });
  const right = late.password;
  // Whose request it is comes before what it holds.
  for (const by of ["checkout guest", "agent"] as const)
    for (const [to, body] of [
      [path, "{"],
      [path, { newPassword: fresh(), currentPassword: right }],
      [confirming, "{"],
      [confirming, { password: right }],
    ] as const)
      await refused(bench, `${to} by the ${by}`, 403, own, asks(bench, to, by, body));
  for (const to of [path, confirming])
    await refused(bench, `${to} by an agent of theirs`, 403, own, asks(bench, to, { headers: manages }, {}));
  for (const [name, caller] of Object.entries(fixture.callers))
    if (caller.may === null)
      for (const to of [path, confirming])
        await compare.same(`${to} by ${name}`, 401, asks(bench, to, name as CallerName, {}));

  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
    ["nothing", {}],
    ["a number", { newPassword: 123_456_789_012, currentPassword: right }],
    ["an empty one", { newPassword: "", currentPassword: right }],
  ] as const) {
    await refused(bench, name, 400, needsNew, asks(bench, path, late, body));
    const other = await somebody(bench, { isLate: true });
    await refused(bench, `${name} to confirm`, 403, incorrect, asks(bench, confirming, other, body));
  }
  for (const [name, status, word, newPassword, current] of [
    ["no current one, late", 403, "current_password_required", fresh(), undefined],
    ["an empty current one, late", 403, "current_password_required", fresh(), ""],
    ["a current one that is a list, late", 403, "current_password_required", fresh(), [right]],
    ["a weak one without the current one, late", 403, "current_password_required", "x", undefined],
    ["a weak one with a wrong current one", 403, "current_password_incorrect", "x", `${right} `],
    ["the same one", 400, "new_password_unchanged", right, right],
    ["one that is too short", 400, "password_too_short", "vk7 rjq mbx", right],
    ["one of eleven characters that count twice", 400, "password_too_short", "\u{1f0a1}".repeat(11), right],
    ["one that is common", 400, "password_too_common", "P a s s w o r d !!!", right],
    ["one that is common in wide letters", 400, "password_too_common", "\uff30\uff21\uff33\uff33word2030", right],
    ["one that is a run", 400, "password_too_common", "qwertyuiop12", right],
    ["one that is repeated", 400, "password_too_common", "\u00e9abc\u00e9abc\u00e9abc", right],
  ] as const)
    for (const door of doors) {
      // Each is counted twice behind the hosts, and one is wrong.
      await refused(bench, `${name}, ${door}`, status, code(word), change(bench, late, newPassword, current), door);
    }
  const none = await somebody(bench, { has: "none", isLate: true });
  await refused(bench, "the first one, late", 403, code("recent_sign_in_required"), change(bench, none, fresh()));
  const soon = await somebody(bench);
  await refused(bench, "a wrong one, soon after", 403, incorrect, change(bench, soon, fresh(), "another"));
  await refused(bench, "a weak one, soon after", 400, code("password_too_short"), change(bench, soon, "x"));
  const odd = await somebody(bench, { has: "unreadable" });
  await refused(bench, "one that nobody can read", 403, incorrect, change(bench, odd, fresh(), odd.password));
  // A sign-in from before the first proof changes nothing.
  const proven = await somebody(bench, { proven: ago(-day), row: { set_aside_at: ago(day) } });
  const conflict = code("password_change_conflict");
  await refused(bench, "proven since", 409, conflict, change(bench, proven, fresh(), proven.password));
  await refused(bench, "confirmed, proven since", 403, own, confirm(bench, proven, proven.password));
  for (const who of [late, none, soon, odd, proven]) await did(bench, "what was refused", who, [0, 0, 0]);

  // More than any page sends, which the TypeScript reads to its end.
  for (const to of [path, confirming]) {
    const large = await somebody(bench);
    const ask = asks(bench, to, large, { password: "x".repeat(65_536), currentPassword: "x".repeat(65_536) });
    await compare.alone(`${to}, too large`, "native", ask, "front", 413);
    await did(bench, "too large", large, [0, 0, 0]);
  }
}

/**
 * Lets a request in, has it wait for the stream of its own sign-in, and ends that first. `end` says how, in SQL that
 * is given the id of the sign-in and of the person.
 */
export async function signedOutBeneath(
  bench: Bench,
  name: string,
  who: Somebody,
  ask: AskOf,
  end = "UPDATE identity_session_tokens SET expires_at = now() WHERE session_id = $session",
  left: Did = [0, 0, 0],
) {
  const { compare, databases } = bench;
  const of = "SELECT session_id FROM identity_session_tokens WHERE token_hash = $1";
  const own = digest(who.headers["cookie"]!.split("=")[1]!);
  const beneath = async (side: Side) => {
    const client = await databases.on(side, "auth").connect();
    try {
      const sessionId = (await client.query<{ session_id: string }>(of, [own])).rows[0]!.session_id;
      await client.query("BEGIN");
      const [sql, stream] = heldStream(`auth.session-${sessionId}`);
      await client.query(sql, [stream]);
      const answer = compare.alone(name, side, typeof ask === "function" ? ask(side) : ask, "front", 401);
      await until("the change that waits", async () => {
        const waiting = `SELECT EXISTS (SELECT FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock') AS waiting`;
        return (await client.query<{ waiting: boolean }>(waiting)).rows[0]!.waiting;
      });
      await client.query(end.replaceAll("$session", `'${sessionId}'`).replaceAll("$user", `'${who.user}'`));
      await client.query("COMMIT");
      return await answer;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  for (const side of sides) {
    const { text } = await beneath(side);
    compare.note(name, text.includes(code("authentication_required")) ? null : `is ${text.slice(0, 200)} on ${side}`);
  }
  await did(bench, name, who, left);
}

/** A sign-in that ends before the change it asked for is made changes nothing. */
export async function signedOutMeanwhile(bench: Bench) {
  const { compare } = bench;
  const signsIn = (who: Somebody) => post(bench, "/password-sign-in", { email: who.email, password: who.password });
  for (const [name, how, asked] of [
    ["changing", { isLate: true, others: 1 }, (who: Somebody) => change(bench, who, fresh(), who.password)],
    ["changing without the current one", { others: 1 }, (who: Somebody) => change(bench, who, fresh())],
  ] as const) {
    const who = await somebody(bench, how);
    await signedOutBeneath(bench, `${name}, signed out meanwhile`, who, asked(who));
    await session(bench, `${name}, the old one`, signsIn(who), accounts.owner);
    await compare.same(`${name}, others`, 200, bench.at(path, "nobody", { headers: who.others[0]! }));
  }
  const aside = await somebody(bench, { row: { set_aside_at: ago(day) } });
  await signedOutBeneath(bench, "confirming, signed out meanwhile", aside, confirm(bench, aside, aside.password));
  await refused(bench, "confirming, still set aside", 403, code("password_needs_confirmation"), signsIn(aside));

  // By their own event, and by the generation of all sign-ins of theirs, each of which alone is enough.
  // Its id is made as others are, so that both sides' are known to be of the same event.
  const ends = (type: string, stream: string, version: number, payload: string) => `
    INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES (${stream}, ${version}, now())
      ON CONFLICT (stream_id) DO UPDATE SET current_version = ${version};
    INSERT INTO event_store_events
    SELECT (jsonb_populate_record(first, jsonb_build_object(
      'event_id', left(first.event_id, 16) || upper(left(md5(first.event_id || '${type}'), 14)),
      'stream_id', ${stream}, 'stream_version', ${version}, 'event_type', '${type}', 'payload', ${payload},
      'global_position', nextval('event_store_events_global_position_seq')))).*
    FROM event_store_events first WHERE first.stream_id = 'auth.session-' || $session AND first.stream_version = 1`;
  const authority = "auth.user-session-authority";
  const later = "jsonb_build_object('userId', $user, 'sessionGeneration', 1)";
  for (const [name, end, left] of [
    [
      "revoked",
      ends("auth.session.revoked", "'auth.session-' || $session", 2, "jsonb_build_object('sessionId', $session)"),
      [0, 1, 0],
    ],
    [
      "in an earlier generation",
      ends(`${authority}.generation-advanced`, `'${authority}-' || $user`, 1, later),
      [0, 0, 0],
    ],
  ] as const) {
    const who = await somebody(bench, { isLate: true });
    await signedOutBeneath(bench, `changing, ${name}`, who, change(bench, who, fresh(), who.password), end, left);
  }
}

/** A password that was set aside is put back by whoever knows it. */
export async function putBack(bench: Bench) {
  const { compare } = bench;
  const active = '{"status":"active"}';
  const is = async (name: string, who: Somebody, status: string) => {
    const { native } = await compare.same(name, 200, bench.at(path, "nobody", { headers: who.headers }));
    compare.note(name, native.text === `{"status":"${status}"}` ? null : `is ${native.text}`);
  };
  for (const door of doors) {
    const who = await somebody(bench, { isLate: true, others: 1, row: { set_aside_at: ago(day) } });
    const name = `set aside, ${door}`;
    await is(name, who, "needs-confirmation");
    await refused(bench, `${name}, a wrong one`, 403, incorrect, confirm(bench, who, `${who.password} `), door);
    await is(`${name}, still`, who, "needs-confirmation");
    for (const when of ["once", "again"]) {
      const { native } = await compare.same(`${name}, ${when}`, 200, confirm(bench, who, who.password), { door });
      compare.note(name, native.text === active ? null : `is ${native.text}`);
    }
    await is(`${name}, put back`, who, "active");
    const signIn = post(bench, "/password-sign-in", { email: who.email, password: who.password });
    await session(bench, `${name}, signing in`, signIn, accounts.owner);
    await compare.same(`${name}, others`, 200, bench.at(path, "nobody", { headers: who.others[0]! }));
    await did(bench, name, who, [0, 0, 0]);
  }
  const none = await somebody(bench, { has: "none" });
  await refused(bench, "nothing to confirm", 403, incorrect, confirm(bench, none, "whatever"));
}

/** Five wrong ones are the last, on both routes together. */
export async function often(bench: Bench) {
  const who = await somebody(bench, { isLate: true });
  const other = await somebody(bench, { isLate: true });
  const wrong = (n: number, by: Somebody, more = {}) =>
    n % 2 ? confirm(bench, by, "another", more) : change(bench, by, fresh(), "another", more);
  for (let n = 0; n < 5; n += 1) await refused(bench, `try ${n} of a person`, 403, incorrect, wrong(n, who));
  const right = [change(bench, who, fresh(), who.password), confirm(bench, who, who.password)];
  for (const ask of [...right, asks(bench, path, who, "{")])
    await refused(bench, "the right one after five", 429, byWhom, ask);
  // Signing in counts for itself.
  const signIn = post(bench, "/password-sign-in", { email: who.email, password: who.password });
  await session(bench, "signing in after five", signIn, accounts.owner);
  await did(bench, "after five", who, [0, 0, 0]);

  const near = { "x-forwarded-for": "2001:db8:4c::1" };
  for (let n = 0; n < 5; n += 1) {
    const one = await somebody(bench, { isLate: true });
    await refused(bench, `try ${n} of a place`, 403, incorrect, wrong(n, one, near));
  }
  await refused(bench, "somebody else of the place", 429, byPlace, confirm(bench, other, other.password, near));
  await refused(bench, "both are full", 429, byWhom, confirm(bench, who, who.password, near));
  await bench.compare.same("the same person elsewhere", 200, confirm(bench, other, other.password));
}

const passwords = "identity_password_credentials";
const replaced: Caught = { table: passwords, on: `BEFORE UPDATE ON ${passwords}`, when: "true" };
const events = "event_store_events";
const recorded = (type: string): Caught => ({
  table: events,
  on: `BEFORE INSERT ON ${events}`,
  when: `NEW.event_type = 'identity.user.${type}'`,
});
/** The first thing a change does once it is stored. */
export const revoking: Caught = {
  table: events,
  on: `BEFORE INSERT ON ${events}`,
  when: "NEW.event_type = 'auth.session.revoked'",
};
const [enabled, attached] = [recorded("auth-method-enabled"), recorded("password-credential-attached")];

/** The host dies at each step of a change, and the same request finishes it. */
export async function lostChanges(bench: Bench) {
  const { compare, databases } = bench;
  // Where the native host dies, whether that is stored, the write that fails to leave as much on the other side, and
  // how many positions that one took and this one did not.
  for (const [name, context, dies, isStored, fails, skips, left] of [
    ["before it is stored", "auth", replaced, false, replaced, 0, [0, 0, 0]],
    [
      "once it is stored",
      "auth",
      { ...replaced, kind: "CONSTRAINT", on: `AFTER UPDATE ON ${passwords} DEFERRABLE INITIALLY DEFERRED` },
      true,
      revoking,
      2,
      [1, 0, 0],
    ],
    ["before Identity knows of it", "identity", enabled, false, enabled, 0, [1, 2, 0]],
    ["halfway through Identity", "identity", committing(enabled), true, attached, 1, [1, 2, 1]],
    ["before the answer", "identity", committing(attached), true, null, 0, [1, 2, 2]],
  ] as const satisfies readonly (readonly [
    string,
    PlatformApiContextName,
    Caught,
    boolean,
    Caught | null,
    number,
    Did,
  ])[]) {
    const who = await somebody(bench, { isLate: true, others: 2, chooses: true });
    const now = fresh();
    const ask = change(bench, who, now, who.password);
    const undo = fails && (await trap(databases.on("typescript", context), true, fails));
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", fails ? 500 : 200);
    await undo?.();
    await strike(bench, context, name, ask, dies, isStored);
    const skip = `SELECT nextval('${events}_global_position_seq') FROM generate_series(1, ${skips})`;
    await databases.on("native", context).query(skip);
    await did(bench, `${name}, lost`, who, left);
    // Those that ended already are still listed, because nothing applies the events here.
    await changed(bench, `${name}, again`, who, ask, now, 2);
    await did(bench, `${name}, again`, who, [1, 2, 2]);
  }
}

/** What both stored of all that, and that none of it is in what the native host tells others. */
export async function storedChanges({ compare, databases, hosts }: Bench) {
  // The time in the text is the one the change was stored at, which may be of another minute on each side.
  const at = `to_char(source_occurred_at AT TIME ZONE 'UTC', 'FMMonth FMDD, YYYY "at" FMHH12:MI AM')`;
  const emails = `SELECT regexp_replace(
        replace((to_jsonb(row) - 'outbox_id' - 'delivery_id')::text, ${at}, 'then'),
        '(correlationId[^0-9a-f]+)' || correlation_id, '\\1its own'
      ) || ' ' ||
      (position(${at} || ' UTC.' IN message_json::text) > 0) || ' ' ||
      (delivery_id LIKE '%' || source_event_id || '%') || ' ' ||
      replace(delivery_id, source_event_id, 'its own') AS row
    FROM notification_outbox row WHERE ${ofChanges} ORDER BY outbox_id`;
  const all = await compare.rows("emails", (side) => databases.on(side, "auth"), emails);
  compare.note("emails", all > 10 ? null : "are too few");
  for (const side of sides) {
    const { rows } = await databases.on(side, "auth").query<{ row: string }>(emails);
    const odd = rows.filter(({ row }) => !/\} true true (?:auth:|notification-delivery:v1:auth%3A)/u.test(row));
    compare.note("emails", odd.length === 0 ? null : `${odd.length} on ${side} do not fit what they were made of`);
  }
  const own = `stream_id IN (${known.map((user) => `'identity.user-${user}'`).join(", ")})`;
  // Identity is asked in a span of its own by the TypeScript, and in the request's by the native host.
  const theirs = `SELECT (to_jsonb(row) - 'span_id' - 'parent_span_id')::text AS row
    FROM event_store_events row WHERE ${own} ORDER BY global_position`;
  const told = await compare.rows("what Identity knows", (side) => databases.on(side, "identity"), theirs);
  compare.note("what Identity knows", told > known.length ? null : "is nothing new");
  const changedOnes = `SELECT concat_ws(' ', credential_id, user_id, set_aside_at IS NULL, left(secret_hash, 22),
      to_jsonb(created_at), to_jsonb(updated_at)) AS row
    FROM identity_password_credentials WHERE user_id IN (${known.map((user) => `'${user}'`).join(", ")})
    ORDER BY user_id`;
  await compare.rows("passwords that were changed", (side) => databases.on(side, "auth"), changedOnes);
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...secrets, "Your password was changed", "/account/security"])
      if (secret.length > 7) compare.note(name, text.includes(secret) ? "hold something of a change" : null);
}

/** Many at once, half of them at either host. */
export async function rushOfChanges(bench: Bench) {
  const { compare, databases } = bench;
  const how = (answers: readonly Answer[], status: number) => answers.filter((one) => one.status === status).length;
  // Each wants another one: the first is it, and the current one of all others is wrong from then on.
  const one = await somebody(bench, { isLate: true, others: 3 });
  const wanted = Array.from({ length: 8 }, fresh);
  const asked = wanted.map((now) => change(bench, one, now, one.password));
  const answers = await atOnce(bench, "many changes", [200, 403, 409, 429, 503], asked);
  const winner = answers.findIndex(({ status }) => status === 200);
  compare.note("many changes", how(answers, 200) === 1 ? null : `${how(answers, 200)} were made`);
  await did(bench, "many changes", one, [1, 3, 2]);
  const signIn = (password: string) => post(bench, "/password-sign-in", { email: one.email, password });
  await compare.alone("the one that was made", "native", signIn(wanted[winner] ?? ""), "front", 200);
  await compare.alone("one that was not", "native", signIn(wanted[(winner + 1) % 8]!), "front", 401);

  // One request many times is one change. All of them can be told that a sign-in was just ended by another, and then
  // the next one finishes it.
  const same = await somebody(bench, { isLate: true, others: 3 });
  const now = fresh();
  const repeated = Array.from({ length: 8 }, () => change(bench, same, now, same.password));
  // A sixth is refused while five are looked at.
  await atOnce(bench, "one change, many times", [200, 409, 429, 503], repeated);
  await compare.alone("one change, once more", "native", repeated[0]!, "front", 200);
  await did(bench, "one change, many times", same, [1, 3, 2]);

  // Whoever signs in with the old one meanwhile is out in the end.
  const beside = await somebody(bench, { isLate: true });
  const old = { email: beside.email, password: beside.password };
  const signIns = Array.from({ length: 11 }, () => post(bench, "/password-sign-in", old));
  const latest = fresh();
  const both = [...signIns.slice(0, 4), change(bench, beside, latest, beside.password), ...signIns.slice(4)];
  const mixed = await atOnce(bench, "signing in beside a change", [200, 401, 429, 503], both);
  compare.note("signing in beside a change", mixed[4]!.status === 200 ? null : `is ${mixed[4]!.status}`);
  const live = `SELECT count(*) FROM identity_session_tokens tokens
    JOIN event_store_events first ON first.stream_id = 'auth.session-' || tokens.session_id AND first.stream_version = 1
    WHERE first.payload->>'userId' = $1 AND NOT EXISTS (SELECT FROM event_store_events later
      WHERE later.stream_id = first.stream_id AND later.event_type = 'auth.session.revoked')`;
  const { rows } = await databases.on("native", "auth").query<{ count: string }>(live, [beside.user]);
  compare.note("signing in beside a change", rows[0]!.count === "1" ? null : `leaves ${rows[0]!.count} signed in`);
}
