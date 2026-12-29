import { randomUUID } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import {
  align,
  blocking,
  broken,
  committing,
  conflict,
  events,
  inserted,
  invalid,
  isNew,
  isOld,
  keyOf,
  look,
  nothing,
  receipt,
  refusedFor,
  same,
  struck,
  unknown,
  waiting,
  type Told,
} from "./identity-attempts";
import { invitation, invented, managingAgent, platformAgent } from "./identity-fixtures";
import { invitations } from "./identity-members";

const making = "action=create-invitation";
const sending = (one: string) => `action=resend-invitation&target=${one}`;
const cancelling = (one: string) => `action=cancel-invitation&target=${one}`;

const until = "2027-06-30T12:00:00.000Z";
const later = "2027-07-31T12:00:00Z";
const over = "2026-12-01T00:00:00Z";
const forbidden = refusedFor("authorization_forbidden");
const interrupted = refusedFor("interruption-safe-client-required");
const isOver = conflict("conflict");
const isEnded = conflict("owner-state-conflict");
const overtaken = conflict("owner-version-conflict");

/** What an invitation is made of. Its id is one the caller makes up, and not the one it gets. */
const wanted = (who: string, change: Readonly<Record<string, unknown>> = {}) => ({
  accountId: accounts.owner,
  email: `${who}@example.test`,
  roleKey: "viewer",
  invitationId: id("ivt", 900),
  expiresAt: until,
  ...change,
});

const post = ({ at }: Bench, path: string, key: string | null, body: unknown, caller: CallerName) =>
  at(`${invitations}${path}`, caller, {
    method: "POST",
    body,
    ...(key === null ? {} : { headers: { "Idempotency-Key": key } }),
  });
const invite = (bench: Bench, key: string | null, body: unknown, caller: CallerName = "owner") =>
  post(bench, "", key, body, caller);
const resend = (
  bench: Bench,
  key: string | null,
  one: string,
  body: unknown = { expiresAt: later },
  caller: CallerName = "owner",
) => post(bench, `/${one}/resend`, key, body, caller);
const cancel = (bench: Bench, key: string | null, one: string, caller: CallerName = "owner", body: unknown = {}) =>
  post(bench, `/${one}/cancel`, key, body, caller);

type Current = Readonly<{ id: string; version: number; status: string }>;
const currentOf = (told: Partial<Told>) => told.current as Current;

/** Makes one, and tells its id. */
async function made(bench: Bench, word: string, change: Readonly<Record<string, unknown>> = {}) {
  const title = `an invitation for ${word}`;
  const told = await same(bench, title, 200, invite(bench, keyOf(word), wanted("asked", change)), isNew);
  return currentOf(told).id;
}

const audited = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

/** Stores an event on both sides that neither API stores for a caller of these routes. */
async function happened({ databases }: Bench, one: string, version: number, type: string, payload: JsonObject) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.invitation-${one}`,
      expectedVersion: version,
      context: audited,
      events: [{ eventType: `identity.invitation.${type}`, payload }],
    });
}

export async function invited(bench: Bench) {
  const { compare, at } = bench;
  const before = await events(bench);
  const key = keyOf("i-none");
  const good = wanted("one");
  for (const [name, status, ask, expected] of [
    ["a body that is no JSON", 500, invite(bench, key, "{"), {}],
    ["no body", 500, invite(bench, key, ""), {}],
    ["no JSON and no key", 500, invite(bench, "", "{"), {}],
    ["an empty key", 400, invite(bench, "", good), interrupted],
    ["a key of another kind", 400, invite(bench, id("att", 1), "[]"), interrupted],
    ["null", 400, invite(bench, key, "null"), invalid],
    ["a list", 400, invite(bench, key, []), invalid],
    ["nothing", 400, invite(bench, key, {}), invalid],
    ["a field nobody knows", 400, invite(bench, key, { ...good, status: "pending" }), invalid],
    ["no id", 400, invite(bench, key, { ...good, invitationId: undefined }), invalid],
    ["the id of a user", 400, invite(bench, key, { ...good, invitationId: id("usr", 1) }), invalid],
    ["no end", 400, invite(bench, key, { ...good, expiresAt: undefined }), invalid],
    ["an end that is null", 400, invite(bench, key, { ...good, expiresAt: null }), invalid],
    ["an end that is no time", 400, invite(bench, key, { ...good, expiresAt: "soon" }), invalid],
    ["an end that is a day", 400, invite(bench, key, { ...good, expiresAt: "2027-06-30" }), invalid],
    ["an end in no zone", 400, invite(bench, key, { ...good, expiresAt: "2027-06-30T12:00:00+16:00" }), invalid],
    ["an end no month has", 400, invite(bench, key, { ...good, expiresAt: "2027-02-30T00:00:00Z" }), invalid],
    ["the account of no kind", 400, invite(bench, key, { ...good, accountId: "x" }), invalid],
    ["a number for an address", 400, invite(bench, key, { ...good, email: 7 }), invalid],
    ["an address that is too long", 400, invite(bench, key, { ...good, email: "x".repeat(1_001) }), invalid],
    ["a role nobody may give", 400, invite(bench, key, { ...good, roleKey: "platform-admin" }), invalid],
    ["a role nobody knows", 400, invite(bench, key, { ...good, roleKey: "clerk" }), invalid],
    ["a role that is null", 400, invite(bench, key, { ...good, roleKey: null }), invalid],
    ["no role", 403, invite(bench, key, { ...good, roleKey: undefined }), forbidden],
    ["another's account", 403, invite(bench, key, { ...good, accountId: accounts.stranger }), forbidden],
    ["a role above their own", 409, invite(bench, key, { ...good, roleKey: "owner" }, "manager"), isEnded],
    // Its account has no history.
    [
      "somebody, by an administrator",
      409,
      invite(bench, key, { ...good, accountId: undefined }, "platform admin"),
      isOver,
    ],
  ] as const)
    await same(bench, `an invitation of ${name}`, status, ask, expected);
  await same(bench, "what came of no invitation", 200, look(bench, key, making), nothing);
  const after = await events(bench);
  compare.note("invitations that are refused", after === before ? null : `stored ${after - before}`);

  const first = keyOf("i-1st");
  const {
    id: one,
    version,
    status,
  } = currentOf(await same(bench, "a first one", 200, invite(bench, first, good), isNew));
  compare.note("a first one", version === 1 && status === "pending" ? null : `is ${status} at ${version}`);
  compare.note("a first one", one === good.invitationId ? "has the id its caller made up" : null);
  compare.note("a first one", (await events(bench)) === after + 2 ? null : "is not two events");
  const another = conflict("attempt-hash-conflict");
  for (const door of ["front", "back"] as const) {
    const asked = async (name: string, status: number, body: unknown, expected: Partial<Told>) => {
      const told = await same(bench, `${name}, ${door}`, status, invite(bench, first, body), expected, door);
      if (told.current) compare.note(name, currentOf(told).id === one ? null : "is another");
    };
    await asked("the first again", 200, good, isOld);
    const elsewhen = { ...good, invitationId: id("ivt", 901), expiresAt: later };
    await asked("the first with another end", 200, elsewhen, isOld);
    await asked("the first in capitals", 200, { ...good, email: " ONE@Example.test\u00a0" }, isOld);
    await asked("the first key for somebody else", 409, { ...good, email: "two@example.test" }, another);
    await asked("the first key for another role", 409, { ...good, roleKey: "manager" }, another);
    await asked("the first key without an account", 409, { ...good, accountId: undefined }, another);
    await asked("the first key for no invitation", 400, {}, invalid);
    for (const [who, expected] of [
      ["owner", isOld],
      [managingAgent as CallerName, isOld],
      ["manager", nothing],
      ["stranger", nothing],
    ] as const)
      await same(bench, `what came of it, to ${who}, ${door}`, 200, look(bench, first, making, who), expected, door);
    await same(bench, `the first key, to cancel it, ${door}`, 403, cancel(bench, first, one), forbidden, door);
    for (const query of [`${making}&target=${one}`, cancelling(one), sending(one)])
      await same(bench, `what came of ${query}, ${door}`, 200, look(bench, first, query), nothing, door);
    await same(
      bench,
      `what came of it, named emptily, ${door}`,
      200,
      look(bench, first, `${making}&target=`),
      isOld,
      door,
    );
  }
  // It is another attempt for somebody else, and makes another.
  const theirs = currentOf(
    await same(bench, "the same by a manager", 200, invite(bench, first, good, "manager"), isNew),
  );
  compare.note("the same by a manager", theirs.id === one ? "is the same" : null);
  const stranger = { ...good, accountId: accounts.stranger };
  await same(bench, "the same by a stranger", 200, invite(bench, first, stranger, "stranger"), isNew);

  for (const [word, body] of [
    ["i-bare", { ...good, email: undefined, accountId: undefined }],
    ["i-null", { ...good, email: null }],
    ["i-wide", { ...good, roleKey: " fulfillment\ufeff" }],
    [
      "i-dot",
      { ...good, email: "\u0130\u03a3.\u00c9\u{1f0a1}@example.test", expiresAt: "2027-06-30T12:00:00.1+02:00" },
    ],
  ] as const) {
    await same(bench, `one of ${word}`, 200, invite(bench, keyOf(word), body), isNew, "back");
    await same(bench, `one of ${word}, again`, 200, invite(bench, keyOf(word), body), isOld);
  }
  const { native } = await compare.same("the first, read", 200, at(`${invitations}/${one}`, "owner"));
  compare.note("the first, read", native.text.includes("one@example.test") ? null : "is for somebody else");
  const own = id("ivt", 40);
  const unkeyed = invite(bench, null, { ...good, invitationId: own });
  await compare.same("one without a key", 201, unkeyed, { relayed: true });
  await same(bench, "one without a key, cancelled with one", 200, cancel(bench, keyOf("i-own"), own), isNew);
}

export async function ended(bench: Bench) {
  const { compare, at } = bench;
  const one = await made(bench, "i-end");
  const other = await made(bench, "i-othr");
  const none = keyOf("i-no");
  const before = await events(bench);
  for (const [name, status, ask, expected] of [
    ["the id of a user, sent again", 400, resend(bench, "", id("usr", 1), "{"), {}],
    ["no JSON, sent again", 500, resend(bench, none, one, "{"), {}],
    ["an empty key, sent again", 400, resend(bench, "", one), interrupted],
    ["no end, sent again", 400, resend(bench, none, one, {}), invalid],
    ["an end that is no time, sent again", 400, resend(bench, none, one, { expiresAt: "soon" }), invalid],
    [
      "an end in no zone, sent again",
      400,
      resend(bench, none, one, { expiresAt: "2027-06-30T12:00:00-16:00" }),
      invalid,
    ],
    ["a role, sent again", 400, resend(bench, none, one, { expiresAt: later, roleKey: "owner" }), invalid],
    ["the id of a user, cancelled", 400, cancel(bench, "", id("usr", 1)), {}],
    ["an id that is too long, cancelled", 400, cancel(bench, none, `ivt_${"1".repeat(97)}`), invalid],
    ["an empty key, cancelled", 400, cancel(bench, "", one, "owner", "{"), interrupted],
    ["nobody, sent again", 409, resend(bench, none, invitation.nobody), isEnded],
    ["nobody, cancelled", 409, cancel(bench, none, invitation.nobody), isEnded],
    ["another account's, sent again", 403, resend(bench, none, invitation["a stranger's"]), forbidden],
    ["another account's, cancelled", 403, cancel(bench, none, invitation["a stranger's"]), forbidden],
    ["this account's, sent again by a stranger", 403, resend(bench, none, one, undefined, "stranger"), forbidden],
    ["this account's, cancelled by an administrator", 403, cancel(bench, none, one, "platform admin"), forbidden],
    ["one that was accepted, sent again", 409, resend(bench, none, invitation.accepted), isOver],
    ["one that was accepted, cancelled", 409, cancel(bench, none, invitation.accepted), isEnded],
    ["one nobody can read, sent again", 503, resend(bench, none, invitation.unreadable), unknown],
    ["one nobody can read, cancelled", 503, cancel(bench, none, invitation.unreadable), unknown],
    ["one that never began, cancelled", 503, cancel(bench, none, invitation["never begun"]), unknown],
  ] as const)
    await same(bench, name, status, ask, expected);
  for (const query of [sending(one), cancelling(one), sending(invitation.unreadable)])
    await same(bench, `what came of nothing: ${query}`, 200, look(bench, none, query), nothing);
  const after = await events(bench);
  compare.note("changes that are refused", after === before ? null : `stored ${after - before}`);

  const [sent, stopped, twice] = ["i-sent", "i-stop", "i-twic"].map(keyOf) as [string, string, string];
  const is = (name: string, told: Partial<Told>, version: number, status: string) => {
    const found = currentOf(told);
    compare.note(name, found.version === version && found.status === status ? null : JSON.stringify(found));
  };
  is("sent again", await same(bench, "sent again", 200, resend(bench, sent, one), isNew), 2, "pending");
  for (const door of ["front", "back"] as const) {
    await same(bench, `sent again, twice, ${door}`, 200, resend(bench, sent, one), isOld, door);
    const elsewhen = resend(bench, sent, one, { expiresAt: until });
    await same(bench, `sent again until then, ${door}`, 200, elsewhen, isOld, door);
    await same(bench, `the same key for another, ${door}`, 403, resend(bench, sent, other), forbidden, door);
    await same(bench, `the same key to cancel it, ${door}`, 403, cancel(bench, sent, one), forbidden, door);
    await same(bench, `what came of sending it, ${door}`, 200, look(bench, sent, sending(one)), isOld, door);
    await same(bench, `what came of sending another, ${door}`, 200, look(bench, sent, sending(other)), nothing, door);
  }
  const unread = cancel(bench, stopped, one, "owner", "{");
  is("cancelled", await same(bench, "cancelled", 200, unread, isNew, "back"), 3, "cancelled");
  await same(bench, "cancelled, again", 200, cancel(bench, stopped, one), isOld);
  const stored = await events(bench);
  is("cancelled twice", await same(bench, "cancelled twice", 200, cancel(bench, twice, one), isNew), 3, "cancelled");
  compare.note("cancelled twice", (await events(bench)) === stored + 1 ? null : "is more than a receipt");
  await same(bench, "cancelled twice, again", 200, cancel(bench, twice, one), isOld, "back");
  await same(bench, "sent again once cancelled", 409, resend(bench, keyOf("i-late"), one), isOver);
  for (const [name, word, query] of [
    ["making it", "i-end", making],
    ["sending it", "i-sent", sending(one)],
    ["cancelling it", "i-stop", cancelling(one)],
    ["cancelling it twice", "i-twic", cancelling(one)],
  ] as const)
    is(name, await same(bench, `what came of ${name}`, 200, look(bench, keyOf(word), query), isOld), 3, "cancelled");

  const past = await made(bench, "i-past", { expiresAt: over });
  await same(bench, "one that is over, sent again", 409, resend(bench, none, past), isOver);
  await same(bench, "one that is over, cancelled", 409, cancel(bench, none, past), isOver);
  const shut = await made(bench, "i-shut");
  const end = resend(bench, keyOf("i-shu2"), shut, { expiresAt: over });
  is("sent again until it was over", await same(bench, "sent again until it was over", 200, end, isNew), 2, "pending");
  await same(bench, "cancelled when it was over", 409, cancel(bench, none, shut), isOver);
  for (const [word, type, payload] of [
    ["i-acc", "accepted", { userId: id("usr", 3), acceptedAt: "2026-12-20T00:00:00.000Z" }],
    ["i-dec", "declined", {}],
    ["i-exp", "expired", {}],
  ] as const) {
    const gone = await made(bench, word);
    await happened(bench, gone, 1, "acceptance-token-issued", { tokenHash: invented.proof, expiresAt: until });
    await happened(bench, gone, 2, type, payload);
    await same(bench, `one that was ${type}, sent again`, 409, resend(bench, none, gone), isOver);
    await same(bench, `one that was ${type}, cancelled`, 409, cancel(bench, none, gone), isEnded);
    is(
      type,
      await same(bench, `what came of one that was ${type}`, 200, look(bench, keyOf(word), making), isOld),
      3,
      type,
    );
  }
  await happened(bench, other, 1, "acceptance-token-issued", { tokenHash: invented.proof, expiresAt: until });
  await same(bench, "one that somebody may accept, sent again", 200, resend(bench, keyOf("i-tok"), other), isNew);

  const relay = { relayed: true };
  await compare.same("sent again without a key", 200, resend(bench, null, other), relay);
  await compare.same("cancelled without a key", 200, cancel(bench, null, other), relay);
  await bench.sync();
  for (const path of [invitations, `${invitations}/${one}`, `${invitations}/${past}`, `${invitations}/${other}`])
    await compare.same(`${path} after all`, 200, at(path, "owner"));
}

export async function inviters(bench: Bench) {
  const { fixture } = bench;
  for (const [n, [name, caller]] of Object.entries(fixture.callers).entries()) {
    const who = name as CallerName;
    const refused = refusal(caller, "memberships.manage");
    // Those whose account has a history.
    const status = refused ?? (["platform admin", platformAgent].includes(name) ? 409 : 200);
    const key = keyOf(`i-w${n}`);
    const body = wanted("caller", { accountId: undefined });
    await same(bench, `an invitation by ${name}`, status, invite(bench, key, body, who));
    const asked = look(bench, key, making, who);
    await same(bench, `what came of it, to ${name}`, caller.may === null ? 401 : 200, asked, {
      ...(status === 200 ? isOld : caller.may === null ? {} : nothing),
    });
    const gone = invitation.nobody;
    // Who may make one has used the key for that.
    const otherwise = refused ?? (status === 200 ? 403 : 409);
    await same(bench, `nobody sent again by ${name}`, otherwise, resend(bench, key, gone, undefined, who));
    await same(bench, `nobody cancelled by ${name}`, otherwise, cancel(bench, key, gone, who));
  }

  // All of them are owners. Only one with a verified address, or with none at all, asks others in.
  const unverified: readonly CallerName[] = [
    "member by Google",
    "member with a linked login",
    "member Auth's copy does not have",
    "recovery",
  ];
  const theirs = await made(bench, "i-prv");
  const before = await events(bench);
  for (const [n, caller] of unverified.entries()) {
    const key = keyOf(`i-u${n}`);
    const body = wanted("unverified", { accountId: undefined });
    await same(bench, `somebody asked in by the ${caller}`, 403, invite(bench, key, body, caller));
    await same(bench, `what came of asking, to the ${caller}`, 200, look(bench, key, making, caller), nothing);
    await same(bench, `one sent again by the ${caller}`, 403, resend(bench, key, theirs, undefined, caller));
    await same(bench, `one cancelled by the ${caller}`, 403, cancel(bench, key, theirs, caller));
  }
  bench.compare.note("those who may not ask", (await events(bench)) === before ? null : "stored something");
  const without: CallerName = "member without an email";
  await same(
    bench,
    `one sent again by a ${without}`,
    200,
    resend(bench, keyOf("i-v0"), theirs, undefined, without),
    isNew,
  );
  await same(bench, `one cancelled by a ${without}`, 200, cancel(bench, keyOf("i-v1"), theirs, without), isNew);
}

export async function misread(bench: Bench) {
  const { databases } = bench;
  const word = "i-brk";
  const one = await made(bench, word);
  const ask = invite(bench, keyOf(word), wanted("asked"));
  const both = async (name: string, status: number, expected: Partial<Told>) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `an invitation with ${name}, ${door}`, status, ask, expected, door);
      await same(bench, `what came of it with ${name}, ${door}`, 200, look(bench, keyOf(word), making), expected, door);
    }
  };
  for (const [name, what, column, value] of [
    ["a receipt of another", "receipt", "payload", `jsonb_set(payload, '{result,id}', '"${id("ivt", 1)}"')`],
    ["a receipt that names what it made", "receipt", "payload", `jsonb_set(payload, '{target}', '"${one}"')`],
    ["a receipt of no event", "receipt", "payload", "jsonb_set(payload, '{events}', '[]')"],
    ["an address that is not the one proven", "name", "payload", 'payload || \'{"email": "other@example.test"}\''],
    ["the account of another", "name", "payload", `payload || '{"accountId": "${accounts.stranger}"}'`],
    ["an id that is not its own", "name", "payload", `payload || '{"invitationId": "${id("ivt", 1)}"}'`],
    ["an event that does not make it", "name", "event_type", "'identity.invitation.cancelled'"],
  ] as const) {
    const isAnother = name === "a receipt that names what it made" || name === "the account of another";
    await broken(bench, what, column, value, async () => {
      if (!isAnother) return both(name, 503, unknown);
      for (const door of ["front", "back"] as const) {
        await same(bench, `an invitation with ${name}, ${door}`, 403, ask, forbidden, door);
        const asked = look(bench, keyOf(word), making);
        await same(bench, `what came of it with ${name}, ${door}`, 200, asked, nothing, door);
      }
    });
  }
  await both("nothing broken", 200, isOld);

  // A receipt of a change that changed nothing is the last event there is.
  await same(bench, "a cancellation before the damage", 200, cancel(bench, keyOf("i-bk1"), one), isNew);
  const quiet = cancel(bench, keyOf("i-bk2"), one);
  await same(bench, "another before the damage", 200, quiet, isNew);
  for (const [name, value] of [
    ["that says it changed something", "jsonb_set(payload, '{result,changed}', 'true')"],
    ["of an earlier version", "jsonb_set(jsonb_set(payload, '{priorVersion}', '1'), '{committedVersion}', '1')"],
  ] as const)
    await broken(bench, "name", "payload", value, async () => {
      for (const door of ["front", "back"] as const)
        await same(bench, `a receipt ${name}, ${door}`, 503, quiet, unknown, door);
    });
  await same(bench, "another after the damage", 200, quiet, isOld);

  // Nothing new is made for an account nobody can read. What was made for it is still told.
  const rename = async (from: string, to: string) => {
    for (const side of sides)
      await databases
        .on(side, "identity")
        .query("UPDATE event_store_events SET event_type = $1 WHERE stream_id = $2 AND event_type = $3", [
          `identity.account.${to}`,
          `identity.account-${accounts.owner}`,
          `identity.account.${from}`,
        ]);
  };
  await rename("profile-updated", "renamed");
  const fresh = invite(bench, keyOf("i-acct"), wanted("later"));
  await same(bench, "an invitation to an account nobody can read", 503, fresh, unknown);
  await same(bench, "what was made for an account nobody can read", 200, ask, isOld);
  await rename("renamed", "profile-updated");
  await same(bench, "an invitation to an account that is known again", 200, fresh, isNew);
}

const accountStream = `identity.account-${accounts.owner}`;

export async function delayed(bench: Bench) {
  const { databases } = bench;
  const one = await made(bench, "i-held");
  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  const long = invite(bench, keyOf("i-long"), wanted("long"));
  await blocking(bench, row(accountStream), () =>
    same(bench, "an invitation while the account is held for long", 409, long, overtaken),
  );
  await align(bench);
  await same(bench, "what came of it", 200, look(bench, keyOf("i-long"), making), nothing);
  const stop = cancel(bench, keyOf("i-stp2"), one);
  await blocking(bench, row(`identity.invitation-${one}`), () =>
    same(bench, "an invitation that is held for long, cancelled", 409, stop, overtaken),
  );
  await align(bench);

  /** What everybody holds who changes something that depends on the account. */
  const scope = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))", [
      JSON.stringify(["identity", "tnt_identity", "account", accounts.owner]),
    ]);
  await blocking(bench, scope, async () => {
    await same(bench, "an invitation while the account is locked for long", 503, long, unknown);
    await same(bench, "one is cancelled while the account is locked", 200, stop, isNew);
  });
  await align(bench);
  await blocking(bench, scope, async (release) => {
    const asked = same(bench, "an invitation while the account is locked for a moment", 200, long, isNew);
    await waiting(bench);
    await release();
    await asked;
  });

  const renamed = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStreamsInTransaction(client, [
      {
        streamId: accountStream,
        expectedVersion: accountVersion,
        context: audited,
        events: [{ eventType: "identity.account.profile-updated", payload: { name: "Nobody", displayName: "Nobody" } }],
      },
    ]);
  const { rows } = await databases.on("native", "identity").query<{
    version: string;
  }>("SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1", [accountStream]);
  const accountVersion = Number(rows[0]!.version);
  const late = invite(bench, keyOf("i-lat2"), wanted("late"));
  await blocking(bench, renamed, async (release) => {
    const asked = same(bench, "an invitation to an account that changes first", 409, late, overtaken);
    await waiting(bench);
    await release();
    await asked;
  });
  await align(bench);
  await same(bench, "an invitation to an account that changed first, again", 200, late, isNew);
}

export async function died(bench: Bench) {
  const created = "identity.invitation.created";
  for (const [word, write, isStored] of [
    ["i-x1", inserted(receipt), false],
    ["i-x2", inserted(created), false],
    ["i-x3", committing(created), true],
  ] as const) {
    const key = keyOf(word);
    await struck(bench, word, write, isStored, { key, ask: invite(bench, key, wanted(word)), query: making });
  }
  const one = await made(bench, "i-x4");
  const key = keyOf("i-x5");
  await struck(bench, "i-x5", committing("identity.invitation.cancelled"), true, {
    key,
    ask: cancel(bench, key, one),
    query: cancelling(one),
  });
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const kinds = async (type: string, one: string) => {
    const sql = "SELECT count(*) AS count FROM event_store_events WHERE event_type = $1 AND stream_id = $2";
    const values = [`identity.invitation.${type}`, `identity.invitation-${one}`];
    return Number((await databases.on("native", "identity").query<{ count: string }>(sql, values)).rows[0]!.count);
  };
  const crowd = async (name: string, asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, [200, 409, 503], asks);
    const lost = answers.filter(({ status }, n) => status === 503 && n % 2 === 0).length;
    must(`${name}: unknown to the native host`, lost, 0);
    return answers.filter(({ status }) => status === 200).map((answer) => answer.json<Told>());
  };
  const newly = (told: readonly Told[]) => told.filter(({ newlyCommitted }) => newlyCommitted).length;

  const before = await events(bench);
  const once = invite(bench, randomUUID(), wanted("once"));
  const same = await crowd(
    "one invitation many times",
    Array.from({ length: crowded }, () => once),
  );
  must("one invitation many times", newly(same), 1);
  must("one invitation many times: events", (await events(bench)) - before, 2);
  const one = currentOf(same[0]!).id;
  must("one invitation many times: ids", new Set(same.map((told) => currentOf(told).id)).size, 1);

  const many = Array.from({ length: crowded }, (_, n) => invite(bench, randomUUID(), wanted(`many-${n}`)));
  await crowd("many invitations", many);
  const ids = new Set<string>();
  for (const ask of many)
    ids.add(
      currentOf((await compare.alone("many invitations, after all", "native", ask, "front", 200)).json<Told>()).id,
    );
  must("many invitations: ids", ids.size, crowded);
  for (const each of ids) must("many invitations: events", await kinds("created", each), 1);

  const stops = Array.from({ length: crowded }, () => cancel(bench, randomUUID(), one));
  await crowd("many cancel one", stops);
  for (const ask of stops) await compare.alone("many cancel one, after all", "native", ask, "front", 200);
  must("many cancel one: events", await kinds("cancelled", one), 1);
}
