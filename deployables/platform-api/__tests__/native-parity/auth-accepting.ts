import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import { confirmed, identityEvent, made, person, recorded, unproven, type Loss, type Person } from "./auth-codes";
import { admitted, founders } from "./auth-links";
import { did } from "./auth-password-change";
import { born, newPasskey, type Making } from "./auth-passkey-holders";
import { of, told as toldToSign } from "./auth-passkeys";
import { committing, elsewhere, given, inserted, keeping, post, refused, session } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import { readable, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { tell } from "./identity-fixtures";
import { ago, day, minute } from "./times";

const path = "/invitations/accept";
const asksWhat = "/invitations/acceptance-status";
const doors = ["front", "back"] as const satisfies readonly Door[];
const code = (text: string) => `"code":"${text}"`;
const invalid = code("invitation_attempt_invalid");
const conflict = code("invitation_attempt_conflict");
const ambiguous = code("invitation_attempt_ambiguous");
const short = code("password_too_short");
const ofInvitation = `"surface":"auth.invitation.accept.identifier"`;
const ofPlace = `"surface":"auth.invitation.accept.ip"`;
const failed = `"error"`;
const label = "Invited key";
/** Everybody who is new here is reached at an address that begins with this. */
const ours = "invited-to-join-";
const attached = "password-credential-attached";
/** All that an attempt stores: that it began, and each of its steps. */
const whole = 15;
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** The same time as an event tells it, which knows no microseconds. */
const inEvents = (milliseconds: number) => ago(milliseconds).replace("456Z", "Z");

/** None of it may be logged. */
const secrets: string[] = [];
export const password = () => {
  const secret = `Joined ${randomBytes(18).toString("base64url")}`;
  secrets.push(secret);
  return secret;
};

type Said = readonly [type: string, payload: JsonObject];
type How = Readonly<{
  email?: string;
  role?: string;
  /** An account that is there already. */
  account?: string;
  /** What became of the account and of the invitation. */
  accountThen?: readonly Said[];
  then?: readonly Said[];
}>;
type Invitation = Readonly<{ invitationId: string; token: string; email: string }>;

let invitations = 700;
/** Somebody is invited to an account of its own, and sent a link. */
export async function invite({ databases }: Bench, how: How = {}): Promise<Invitation> {
  const n = (invitations += 1);
  const { account = id("acc", 3_000 + n), email = `${ours}${n}@example.test`, role = "viewer" } = how;
  const invitationId = id("ivt", n);
  const token = `invite_${randomBytes(18).toString("hex")}`;
  const until = inEvents(-day);
  for (const side of sides) {
    const db = databases.on(side, "identity");
    if (!how.account) {
      const name = `Joined ${n}`;
      await tell(db, "account", account, [
        ["created", { accountId: account, name, accountType: "business", displayName: name }],
        ...(how.accountThen ?? []),
      ]);
      const row = { account_id: account, name, display_name: name, account_type: "business", status: "active" };
      await insert(databases.on(side, "auth"), "auth_identity_accounts", row);
    }
    await tell(db, "invitation", invitationId, [
      ["created", { invitationId, accountId: account, email, roleKey: role, expiresAt: until }],
      ["acceptance-token-issued", { tokenHash: digest(token), expiresAt: until }],
      ...(how.then ?? []),
    ]);
  }
  return { invitationId, token, email };
}

/** Somebody whom Identity finds by their address. */
export async function known(bench: Bench, how: Parameters<typeof person>[1] = {}): Promise<Person> {
  const who = await person(bench, how);
  for (const side of sides) {
    const db = bench.databases.on(side, "identity");
    const name = { display_name: "Changes", given_name: "Changes", family_name: "" };
    await insert(db, "identity_users", { user_id: who.user, ...name, primary_email: who.email, status: "active" });
    await insert(db, "identity_user_emails", {
      email: who.email,
      user_id: who.user,
      contact_method_id: id("ctm", 10 * Number(who.user.slice(-16))),
      is_verified: how.address ?? false,
    });
  }
  return who;
}

type Headers = Readonly<Record<string, string>>;
/** An attempt, as a page of ours sends it time and again until it is told what came of it. */
type Attempt = Readonly<{ attemptId: string; body: (side: Side) => object; headers?: Headers }>;
export const by = (
  { invitationId, token }: Invitation,
  secret: string,
  more: object = {},
  headers?: Headers,
): Attempt => {
  const attemptId = randomUUID();
  return { attemptId, body: () => ({ attemptId, invitationId, token, password: secret, ...more }), headers };
};
/** With a passkey the browser made for it. */
export async function byKey(bench: Bench, name: string, one: Invitation, email = one.email, making?: Making) {
  const passkey = newPasskey(false);
  secrets.push(passkey.external, passkey.key);
  const asking = post(bench, "/passkeys/challenge", { purpose: "passkey-register", email });
  const asked = of(await bench.compare.same(`asking for ${name}`, 200, asking, { told: toldToSign }));
  const attemptId = randomUUID();
  const { invitationId, token } = one;
  const body = (side: Side) => {
    const { challengeId, challenge } = asked(side);
    const webauthnResponse = JSON.stringify(born(passkey, challenge, making));
    const externalCredentialId = passkey.external;
    return { attemptId, invitationId, token, challengeId, challenge, externalCredentialId, label, webauthnResponse };
  };
  return { attemptId, body } satisfies Attempt;
}
const send =
  (bench: Bench, to: string, { attemptId, body, headers }: Attempt, at = elsewhere()) =>
  (side: Side): Ask =>
    bench.at(to, "nobody", {
      method: "POST",
      body: body(side),
      headers: { "idempotency-key": attemptId, ...at, ...headers },
    });
export const accept = (bench: Bench, one: Attempt, at?: Headers) => send(bench, path, one, at);

/** How much of an attempt is stored. */
export async function went({ compare, databases }: Bench, name: string, { attemptId }: Attempt, wanted: number) {
  const sql = "SELECT count(*) FROM event_store_events WHERE stream_id = $1";
  const db = databases.on("native", "auth");
  const { rows } = await db.query<{ count: string }>(sql, [`auth.invitation-acceptance-${attemptId}`]);
  compare.note(name, Number(rows[0]!.count) === wanted ? null : `stored ${rows[0]!.count}, not ${wanted}`);
}

type Outcome = "ambiguous" | "confirming" | "accepted-reauth-required";
/** Both say that it is so, with nothing that lets anybody in. */
async function is(bench: Bench, name: string, wanted: Outcome, ask: (side: Side) => Ask, door: Door = "front") {
  await refused(bench, name, 200, `"type":"${wanted}"`, ask, door);
}

/** They are let in once. Whoever asks again is told that they have to sign in. */
export async function lets(bench: Bench, name: string, one: Attempt, door: Door = "front") {
  const answers = await given(bench, name, "session-started", accept(bench, one), door);
  const { native } = answers;
  bench.compare.note(name, native.text.includes(one.attemptId) ? null : "does not name the attempt");
  await went(bench, name, one, whole);
  return answers;
}
async function again(bench: Bench, name: string, one: Attempt) {
  const over = "accepted-reauth-required";
  for (const door of doors) {
    await is(bench, `${name}, again, ${door}`, over, accept(bench, one), door);
    await is(bench, `${name}, asked, ${door}`, over, send(bench, asksWhat, one), door);
  }
  await went(bench, `${name}, again`, one, whole);
}

export async function accepting(bench: Bench) {
  const { compare, databases } = bench;
  for (const door of doors) {
    const one = await invite(bench);
    const name = `somebody new who is invited, ${door}`;
    const attempt = by(one, password());
    await is(bench, `${name}, before`, "ambiguous", send(bench, asksWhat, attempt), door);
    const { native } = await lets(bench, name, attempt, door);
    compare.note(name, native.text.includes(`"firstProof"`) ? "tells of a first proof" : null);
    await made(bench, name, one.email, 3);
    await founders(bench, name, one.email, 0);
    for (const at of doors)
      await is(bench, `${name}, again, ${at}`, "accepted-reauth-required", accept(bench, attempt), at);
    await is(bench, `${name}, asked`, "accepted-reauth-required", send(bench, asksWhat, attempt));
    await refused(bench, `${name}, a sixth`, 429, ofInvitation, accept(bench, attempt));

    const key = await invite(bench);
    const withKey = `with a passkey, ${door}`;
    const asked = await byKey(bench, withKey, key);
    await lets(bench, withKey, asked, door);
    await again(bench, withKey, asked);
    await made(bench, withKey, key.email, 3);
  }

  const waited = await invite(bench);
  await admitted(bench, waited.email, 93);
  await lets(bench, "whom the waitlist let in too", by(waited, password()));
  await founders(bench, "whom the waitlist let in too", waited.email, 1);
  for (const [n, role] of ["owner", "manager", "fulfillment"].entries())
    await lets(bench, `as ${role}`, by(await invite(bench, { role }), password()), doors[n % 2]);
  const written = await invite(bench, { email: `  ${ours.toUpperCase()}otherwise@Example.test` });
  await lets(bench, "at an address written otherwise", by(written, password()));
  await made(bench, "at an address written otherwise", `${ours}otherwise@example.test`, 3);

  // Whoever is somebody already accepts with what they have.
  for (const door of doors) {
    const who = await known(bench, { address: true, others: 1 });
    const name = `somebody who is there, ${door}`;
    const attempt = by(await invite(bench, who), who.password);
    await lets(bench, name, attempt, door);
    await recorded(bench, name, who.user, [attached]);
    await did(bench, name, who, [0, 0, 1]);
    await again(bench, name, attempt);

    const bare = await known(bench, { address: true, has: "none" });
    const first = `somebody without a password, ${door}`;
    await lets(bench, first, by(await invite(bench, bare), password()), door);
    await did(bench, first, bare, [1, 0, 2]);
    const keyed = await known(bench, { address: true });
    const added = `somebody who adds a passkey, ${door}`;
    await lets(bench, added, await byKey(bench, added, await invite(bench, keyed)), door);
    await did(bench, added, keyed, [1, 0, 2]);
  }
  for (const side of sides) {
    const said = { accountId: accounts.owner, name: "Owned", accountType: "business", displayName: "Owned" };
    await tell(databases.on(side, "identity"), "account", accounts.owner, [["created", said]]);
  }
  const member = await known(bench, { address: true });
  const second = by(await invite(bench, { email: member.email, account: accounts.owner }), member.password);
  await session(bench, "to an account they are in", accept(bench, second), accounts.owner);
}

/** The link is a first proof of the address, and ends what was set up before it. */
export async function firstProofs(bench: Bench) {
  const { compare } = bench;
  const isFirst = `"firstProof":true`;
  for (const door of doors) {
    const who = await known(bench, unproven);
    const name = `an invitation as a first proof, ${door}`;
    const attempt = by(await invite(bench, who), who.password);
    const { native } = await lets(bench, name, attempt, door);
    compare.note(name, native.text.includes(isFirst) ? null : "does not tell of it");
    await again(bench, name, attempt);

    const stated = await known(bench, { ...unproven, address: true, saidBy: "an operator" });
    const title = `an invitation as a first proof of what an operator confirmed, ${door}`;
    const answers = await lets(bench, title, by(await invite(bench, stated), stated.password), door);
    compare.note(title, answers.native.text.includes(isFirst) ? null : "does not tell of it");
  }
  // From a sign-in of their own it ends nothing.
  const inside = await known(bench, unproven);
  const own = by(await invite(bench, inside), inside.password, {}, inside.headers);
  const { native } = await lets(bench, "a first proof from inside, by an invitation", own);
  compare.note("a first proof from inside, by an invitation", native.text.includes(isFirst) ? "ends something" : null);

  const row = { set_aside_at: ago(minute) };
  const same = await known(bench, { address: true, row });
  await lets(bench, "with the password that was set aside", by(await invite(bench, same), same.password));
  const other = await known(bench, { address: true, row });
  const others = await invite(bench, other);
  await refused(bench, "with a weak one for one that was set aside", 400, short, accept(bench, by(others, "weak")));
  await lets(bench, "with another for one that was set aside", by(others, password()));
}

/** What is refused before anything is stored, and what an attempt can still go on after. */
export async function refusedAccepting(bench: Bench) {
  const { compare } = bench;
  const secret = password();
  const plain = { invitationId: id("ivt", 9_100), token: "invite_nobody", email: "" };
  const attempt = by(plain, secret);
  const { attemptId } = attempt;
  const other = randomUUID();
  const older = "0b0e5f0a-1111-1222-8333-000000000001";
  let n = 0;
  /** Of an invitation of its own, so that no two are counted together. */
  const like = (change: object, headers: Headers = {}): Attempt => {
    const body = { ...attempt.body("native"), invitationId: id("ivt", 9_100 + (n += 1)), ...change };
    return { attemptId, body: () => body, headers };
  };
  const odd: readonly (readonly [name: string, change: object, headers?: Headers])[] = [
    ["another key", {}, { "idempotency-key": other }],
    ["an empty key", {}, { "idempotency-key": "" }],
    ["an attempt that is no id", { attemptId: "1" }, { "idempotency-key": "1" }],
    ["an attempt of another version", { attemptId: older }, { "idempotency-key": older }],
    ["an attempt that is a list", { attemptId: [attemptId] }],
    ["no attempt but the key", { attemptId: undefined }],
    ["something more", { more: 1 }],
    ["another kind of id", { invitationId: "inv_1" }],
    ["no invitation", { invitationId: undefined }],
    ["no token", { token: undefined }],
    ["an empty token", { token: "" }],
    ["a long token", { token: "x".repeat(4_097) }],
    ["a password that is a number", { password: 7 }],
    ["a long name for a passkey", { label: "\u00e9".repeat(4_097) }],
    ["an answer that is no text", { webauthnResponse: {} }],
    ["a long answer", { webauthnResponse: "x".repeat(16_385) }],
  ];
  for (const [name, change, headers] of odd) {
    const one = like(change, headers);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 400, invalid, accept(bench, one), door);
    await is(bench, `${name}, asked`, "ambiguous", send(bench, asksWhat, one));
  }
  const raw = (body: string, headers: Headers): Attempt => ({
    attemptId,
    body: () => body as unknown as object,
    headers,
  });
  for (const [name, body] of [
    ["a list", "[]"],
    ["a text", '"x"'],
    ["null", "null"],
  ] as const) {
    await refused(bench, `${name} with a key`, 400, invalid, accept(bench, raw(body, {})));
    await is(bench, `${name}, asked`, "ambiguous", send(bench, asksWhat, raw(body, {})));
  }
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
  ] as const) {
    await refused(bench, name, 500, failed, accept(bench, raw(body, {})));
    await refused(bench, `${name}, asked`, 503, `"ambiguous"`, send(bench, asksWhat, raw(body, {})));
  }
  await refused(bench, "null without a key", 500, failed, post(bench, path, "null"));
  const { invitationId, token } = await invite(bench);
  const without = post(bench, path, { invitationId, token, password: secret });
  for (const door of doors) await refused(bench, `without an attempt, ${door}`, 400, invalid, without, door);
  const large = accept(bench, like({ label: "x".repeat(65_536) }))("native");
  await compare.alone("an attempt, too large", "native", large, "front", 413);
  // The other side begins an attempt with it that never ends, so it is sent something else that is refused.
  const unkept = like({ label: "a\u0000" });
  const refusedToo = { ...unkept, body: () => ({ ...unkept.body("typescript"), label: 7 }) };
  for (const [side, one] of [
    ["native", unkept],
    ["typescript", refusedToo],
  ] as const) {
    const { text } = await compare.alone("a name that no table holds", side, accept(bench, one)(side), "front", 400);
    compare.note("a name that no table holds", text.includes(invalid) ? null : `says otherwise on ${side}`);
  }

  // Whoever has no good link learns nothing else.
  const until = inEvents(-day);
  const noLinks: readonly (readonly [name: string, how: How, change?: object])[] = [
    ["another token", {}, { token: "invite_another" }],
    ["one that nobody has", {}, { invitationId: id("ivt", 9_099) }],
    ["one that was cancelled", { then: [["cancelled", {}]] }],
    ["one that was declined", { then: [["declined", {}]] }],
    ["one that was accepted", { then: [["accepted", { userId: id("usr", 1), acceptedAt: until }]] }],
    ["one that is over", { then: [["resent", { expiresAt: inEvents(minute) }]] }],
    [
      "one with another link since",
      { then: [["acceptance-token-issued", { tokenHash: digest("x"), expiresAt: until }]] },
    ],
    ["one to an account that is suspended", { accountThen: [["suspended", {}]] }],
    ["one to an account that is closed", { accountThen: [["closed", {}]] }],
    ["one for a role nobody is invited to", { role: "platform-admin" }],
  ];
  for (const [name, how, change] of noLinks) {
    const one = await invite(bench, how);
    const attempt = by(one, secret, change);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 503, ambiguous, accept(bench, attempt), door);
    await is(bench, `${name}, asked`, "ambiguous", send(bench, asksWhat, attempt));
    await went(bench, name, attempt, 0);
    await made(bench, name, one.email, 0);
  }
  for (const [name, how, change] of [
    ["no password", {}, { password: undefined }],
    ["an empty password", {}, { password: "" }],
    ["a passkey beside a password", {}, { externalCredentialId: "a" }],
    ["something to sign that is none", {}, { challengeId: "x y" }],
  ] as const satisfies readonly (readonly [string, How, object])[]) {
    const one = await invite(bench, how);
    const attempt = by(one, secret, change);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 400, invalid, accept(bench, attempt), door);
    await went(bench, name, attempt, 0);
    await made(bench, name, one.email, 0);
  }

  // A better password is no guess, so that nobody runs out of tries while they look for one.
  const choosy = await invite(bench);
  const weak = by(choosy, "weak");
  for (let n = 0; n < 6; n += 1)
    await refused(bench, `a weak password, ${n}`, 400, short, accept(bench, weak), doors[n % 2]!);
  await went(bench, "a weak password", weak, 0);
  await lets(bench, "a better password", by(choosy, password()));

  for (const status of ["suspended", "closed"]) {
    const who = await known(bench, { address: true, status });
    const attempt = by(await invite(bench, who), who.password);
    await refused(bench, `invited and ${status}`, 403, code("user_unavailable"), accept(bench, attempt));
    await went(bench, `invited and ${status}`, attempt, 0);
  }
  // The attempt has begun, and only the right password goes on with it.
  const who = await known(bench, { address: true });
  const one = await invite(bench, who);
  const wrong = by(one, password());
  for (const door of doors) await refused(bench, `a wrong password, ${door}`, 400, invalid, accept(bench, wrong), door);
  await went(bench, "a wrong password", wrong, 1);
  await is(bench, "a wrong password, asked", "confirming", send(bench, asksWhat, wrong));
  const body = () => ({ ...wrong.body("native"), password: who.password });
  await lets(bench, "and then the right one", { ...wrong, body });

  // One attempt is for one invitation and one way to sign in.
  const [first, next] = [await invite(bench), await invite(bench)];
  const begun = by(first, password());
  await lets(bench, "the first of two", begun);
  const moved = { ...begun, body: () => ({ ...by(next, secret).body("native"), attemptId: begun.attemptId }) };
  await refused(bench, "the same attempt for another", 503, ambiguous, accept(bench, moved));
  await is(bench, "the same attempt for another, asked", "ambiguous", send(bench, asksWhat, moved));
  const [key, asked] = [await byKey(bench, "another way", first), begun.attemptId];
  const otherWay = { attemptId: asked, body: (side: Side) => ({ ...key.body(side), attemptId: asked }) };
  await refused(bench, "the same attempt in another way", 409, conflict, accept(bench, otherWay));
  await refused(bench, "another attempt for the same", 503, ambiguous, accept(bench, by(first, secret)));

  // What was asked for is used up with the passkey alone, so the attempt goes on with a good one.
  const signer = await invite(bench);
  const page = { client: { origin: "http://elsewhere.example.test" } };
  const unfit = await byKey(bench, "a passkey for another site", signer, signer.email, page);
  for (const door of doors)
    await refused(bench, `a passkey for another site, ${door}`, 400, invalid, accept(bench, unfit), door);
  await went(bench, "a passkey for another site", unfit, 4);
  const elsewhereAsked = await byKey(bench, "one asked for by another address", signer, "nobody-signs-in@example.test");
  await refused(bench, "one asked for by another address", 503, ambiguous, accept(bench, elsewhereAsked));
}

/** Five an hour are the last for an invitation, and ten for a place, which is counted first. */
export async function acceptingOften(bench: Bench) {
  const one = await invite(bench);
  const wrong = by({ ...one, token: "invite_wrong" }, password());
  for (let n = 0; n < 5; n += 1)
    await refused(bench, `guess ${n}`, 503, ambiguous, accept(bench, wrong), doors[n % 2]!);
  for (const door of doors) {
    await refused(bench, `one guess more, ${door}`, 429, ofInvitation, accept(bench, by(one, password())), door);
    await refused(bench, `asked once more, ${door}`, 429, ofInvitation, send(bench, asksWhat, wrong), door);
  }
  const near = { "x-forwarded-for": "2001:db8:55::1, 10.0.0.1" };
  for (let n = 0; n < 10; n += 1) {
    const nobodys = by({ invitationId: id("ivt", 9_200 + n), token: "invite_nobody", email: "" }, password());
    const ask = n % 2 ? accept(bench, nobodys, near) : null;
    if (ask) await refused(bench, `${n} of a place`, 503, ambiguous, ask);
    else await is(bench, `${n} of a place`, "ambiguous", send(bench, asksWhat, nobodys, near));
  }
  const late = by(await invite(bench), password());
  await refused(bench, "one more of a place", 429, ofPlace, accept(bench, late, near));
  await lets(bench, "the same one elsewhere", late);
}

const events = "event_store_events";
const storing = (when: string): Caught => ({ table: events, on: `BEFORE INSERT ON ${events}`, when });
const starting = storing("NEW.event_type = 'auth.invitation-acceptance.started'");
const step = (stage: string) =>
  storing(`NEW.event_type = 'auth.invitation-acceptance.checkpoint' AND NEW.payload->>'stage' = '${stage}'`);
const attempts = "auth_invitation_acceptance_attempts";
const ending: Caught = { ...keeping(attempts), when: "NEW.terminal_at IS NOT NULL" };
const steps = [
  "registration-started",
  "registered",
  "ceremony-started",
  "ceremony-stored",
  "acceptance-started",
  "accepted",
  "email-started",
  "email-verified",
  "credential-started",
  "credential-attached",
  "store-started",
  "credential-stored",
  "session-started",
  "completed",
] as const;

/** The host dies where the other side fails, with as much left on both. */
async function lose(bench: Bench, [name, context, dies, isStored, fails]: Loss, one: Attempt) {
  const undo = fails && (await trap(bench.databases.on("typescript", context), true, fails));
  const ask = accept(bench, one);
  const other = await bench.compare.alone(`${name}, on the other side`, "typescript", ask("typescript"), "front", 503);
  bench.compare.note(name, other.text.includes(ambiguous) ? null : "says otherwise on the other side");
  await undo?.();
  await strike(bench, context, name, ask("native"), dies, isStored);
}

/** The host dies at each step. Either host goes on with the same attempt, and lets them in once. */
export async function lostAccepting(bench: Bench) {
  let turn = 0;
  const goesOn = async (loss: Loss, stored: number, outcome: Outcome, one: Attempt, isIn = true) => {
    const [name] = loss;
    const door = doors[(turn += 1) % 2]!;
    await lose(bench, loss, one);
    await went(bench, name, one, stored);
    await is(bench, `${name}, asked`, outcome, send(bench, asksWhat, one), door);
    const goes = `${name}, gone on with, ${door}`;
    if (isIn) await lets(bench, goes, one, door);
    else await is(bench, goes, "accepted-reauth-required", accept(bench, one), door);
    await is(bench, `${goes}, again`, "accepted-reauth-required", accept(bench, one));
    await went(bench, goes, one, whole);
  };
  const [none, begun, done] = ["ambiguous", "confirming", "accepted-reauth-required"] as const;

  const user = (type: string) => identityEvent(`user.${type}`);
  const before = (what: string, context: "auth" | "identity", at: Caught): Loss => [
    `before ${what}`,
    context,
    at,
    false,
    at,
  ];
  const all: (readonly [Loss, number, Outcome, boolean?])[] = [
    [before("an attempt begins", "auth", starting), 0, none],
    [["once an attempt has begun", "auth", committing(starting), true, keeping(attempts)], 1, begun],
    [before("they are registered", "identity", identityEvent("registration-operation.claimed")), 2, begun],
    [before("their password is kept", "auth", keeping("identity_password_credentials")), 4, begun],
    [before("Identity accepts it", "identity", identityEvent("invitation.accepted")), 6, begun],
    [before("their address is theirs", "identity", user(confirmed)), 8, done],
    [before("they may sign in with a password", "identity", user("auth-method-enabled")), 10, done],
    [before("Identity knows of the password", "identity", user(attached)), 10, done],
    [before("they are let in", "auth", inserted), 14, done],
    [["once all of it is done", "auth", committing(step("completed")), true, ending], whole, done, false],
    ...steps.map((stage, n) => {
      const outcome = n < steps.indexOf("accepted") ? begun : done;
      return [before(`it is said: ${stage}`, "auth", step(stage)), n + 1, outcome, stage !== "completed"] as const;
    }),
  ];
  for (const [loss, stored, outcome, isIn] of all) {
    const one = await invite(bench);
    await goesOn(loss, stored, outcome, by(one, password()), isIn);
    await made(bench, loss[0], one.email, 3);
  }

  for (const [loss, stored] of [
    [before("their passkey is kept", "auth", keeping("identity_passkey_credentials")), 4],
    [before("it is said that their passkey is kept", "auth", step("ceremony-stored")), 4],
    [before("Identity knows of their passkey", "identity", user("passkey-registered")), 10],
  ] as const) {
    const one = await byKey(bench, loss[0], await invite(bench));
    await goesOn(loss, stored, stored < 7 ? begun : done, one);
  }
  // Somebody who is there is told of the new way in once.
  const bare = await known(bench, { address: true, has: "none" });
  const mail = before("they are told of a password", "auth", keeping("notification_outbox"));
  await goesOn(mail, 4, begun, by(await invite(bench, bare), password()));
  await did(bench, mail[0], bare, [1, 0, 2]);
  // What the first proof ended is told of by the request that lets them in.
  const first = await known(bench, unproven);
  const late = before("they are let in after a first proof", "auth", inserted);
  await goesOn(late, 14, done, by(await invite(bench, first), first.password));
}

/** What both stored of all that, and that none of it is in what the native host tells others. */
export async function storedAccepting({ compare, databases, hosts }: Bench) {
  const receipts = `(SELECT payload FROM ${events} WHERE event_type = 'identity.invitation-acceptance.completed') told`;
  // Each attempt at once: what names it says whom it lets in, and the hash in each of its steps is of that.
  const ofAttempts = `SELECT string_agg(to_jsonb(row)::text, ' ' ORDER BY stream_version) AS row
    FROM ${events} row WHERE event_type LIKE 'auth.invitation-acceptance.%'
    GROUP BY stream_id ORDER BY min(global_position)`;
  const ends = `SELECT attempt_id || ' ' || (terminal_at IS NOT NULL) AS row FROM ${attempts} ORDER BY created_at`;
  const passwords = `SELECT (to_jsonb(row) - 'secret_hash')::text AS row FROM identity_password_credentials row
    WHERE user_id IN (SELECT payload->>'userId' FROM ${events}
      WHERE event_type = 'auth.invitation-acceptance.started') ORDER BY created_at, credential_id`;
  // Identity is asked in a span of its own by the TypeScript, and in the request's by the native host.
  const ofIdentity = `SELECT (to_jsonb(row) - 'event_id' - 'span_id' - 'parent_span_id')::text AS row FROM ${events} row
    WHERE event_type IN ('identity.invitation.accepted', 'identity.invitation-acceptance.completed',
        'identity.onboarding.completed')
      OR stream_id IN (SELECT 'identity.membership-' || (payload->>'membershipId') FROM ${receipts})
      OR (performed_by_user_id = 'usr_identity_system'
        AND stream_id IN (SELECT 'identity.user-' || (payload->>'userId') FROM ${receipts}))
    ORDER BY global_position`;
  for (const [name, context, sql, least] of [
    ["attempts", "auth", ofAttempts, 50],
    ["ends of attempts", "auth", ends, 50],
    ["passwords by an invitation", "auth", passwords, 30],
    ["acceptances", "identity", ofIdentity, 150],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(name, rows >= least ? null : `are ${rows}`);
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const) {
    compare.note(name, /\binvite_[0-9a-f]/u.test(text) ? "hold what lets somebody accept" : null);
    for (const secret of [...secrets, ours, label, "Joined "])
      compare.note(name, text.includes(secret) ? "hold something of an acceptance" : null);
  }
}

/** Many at once, half of them at either host. */
export async function rushOfAccepting(bench: Bench) {
  const { compare } = bench;
  const isIn = ({ status, text }: Readonly<{ status: number; text: string }>) =>
    status === 200 && readable(text).includes(`"type":"session-started"`);
  // Whoever comes while another is at it is told that nobody knows yet.
  const one = await invite(bench);
  const attempt = by(one, password());
  const same = Array.from({ length: 4 }, () => accept(bench, attempt)("native"));
  const answers = await atOnce(bench, "one attempt, many times", [200, 503], same);
  const last = await compare.alone("one attempt, once more", "native", accept(bench, attempt)("native"), "front", 200);
  const letIn = [...answers, last].filter(isIn).length;
  compare.note("one attempt, many times", letIn === 1 ? null : `lets in ${letIn}`);
  await went(bench, "one attempt, many times", attempt, whole);
  await made(bench, "one attempt, many times", one.email, 3);

  const wanted = await invite(bench);
  const many = Array.from({ length: 5 }, () => accept(bench, by(wanted, password()))("native"));
  const joined = await atOnce(bench, "one invitation, many attempts", [200, 503], many);
  const won = joined.filter(isIn).length;
  compare.note("one invitation, many attempts", won === 1 ? null : `lets in ${won}`);
  await made(bench, "one invitation, many attempts", wanted.email, 3);

  // While another native host is at one, this host waits for its turn, but not for long.
  const other = await bench.databases.on("native", "auth").connect();
  const turn = "hashtextextended('auth:native-invitation-acceptance', 0)";
  const next = await invite(bench);
  const waiting = by(next, password());
  const ask = (name: string, status: number) =>
    compare.alone(name, "native", accept(bench, waiting)("native"), "front", status);
  try {
    await other.query(`SELECT pg_advisory_lock(${turn})`);
    const { text } = await ask("one that waits too long", 503);
    compare.note("one that waits too long", text.includes(ambiguous) ? null : "says otherwise");
    await went(bench, "one that waits too long", waiting, 0);
    const waits = ask("one that waits", 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await went(bench, "one that waits", waiting, 0);
    await other.query(`SELECT pg_advisory_unlock(${turn})`);
    compare.note("one that waits", isIn(await waits) ? null : "is not let in");
  } finally {
    await other.query("SELECT pg_advisory_unlock_all()");
    other.release();
  }
  await went(bench, "one that waits", waiting, whole);
  await made(bench, "one that waits", next.email, 3);
}
