import { randomUUID } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { createIdentityOwnerEpochs } from "@chase-sets/identity/server";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides } from "./databases";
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
import { doubted, everywhere, is } from "./identity-consents";
import { managingAgent, member, platformAgent, storeIdentity, tell } from "./identity-fixtures";
import { members } from "./identity-members";

const projection = "identity-membership-projection";
const roleChanged = "identity.membership.role-changed";
const revoked = "identity.membership.revoked";

const forbidden = refusedFor("authorization_forbidden");
const interrupted = refusedFor("interruption-safe-client-required");
const another = conflict("attempt-hash-conflict");
const isOver = conflict("conflict");
const isGone = conflict("owner-state-conflict");
const isLast = conflict("last-active-owner");
const overtaken = conflict("owner-version-conflict");

/** Makes somebody a member on both sides, as an invitation does. */
async function joined({ databases }: Bench, n: number, roleKey: string, accountId: string = accounts.owner) {
  const membershipId = id("mbr", n);
  const granted = { membershipId, userId: id("usr", n), accountId, roleKey };
  for (const side of sides)
    await tell(databases.on(side, "identity"), "membership", membershipId, [["granted", granted]]);
  return membershipId;
}

const asked = (
  { at }: Bench,
  method: "PUT" | "POST",
  path: string,
  key: string | null,
  body: unknown,
  caller: CallerName,
) =>
  at(`${members}/${path}`, caller, { method, body, ...(key === null ? {} : { headers: { "Idempotency-Key": key } }) });
/** Gives them a role, or sends what is no such request. */
const give = (bench: Bench, key: string | null, one: string, role: unknown, caller: CallerName = "owner") => {
  const body = typeof role === "string" && !/^[[{n]/u.test(role) ? { roleKey: role } : role;
  return asked(bench, "PUT", `${one}/role`, key, body, caller);
};
const revoke = (
  bench: Bench,
  key: string | null,
  one: string,
  caller: CallerName = "owner",
  body: unknown = undefined,
) => asked(bench, "POST", `${one}/revoke`, key, body, caller);
const reinstate = (bench: Bench, key: string | null, one: string, caller: CallerName = "owner") =>
  asked(bench, "POST", `${one}/reinstate`, key, undefined, caller);

const changing = (one: string) => `action=change-role&target=${one}`;
const revoking = (one: string) => `action=revoke&target=${one}`;
const reinstating = (one: string) => `action=reinstate&target=${one}`;

/** Those who do not own an account in which they may change who belongs to it. */
export const elsewhere: readonly string[] = ["stranger", "recovery", "platform admin", platformAgent];

export async function moved(bench: Bench) {
  const { compare, at } = bench;
  const one = await joined(bench, 70, "viewer");
  const gone = id("mbr", 8);
  const none = keyOf("m-none");
  const before = await events(bench);
  for (const [name, status, ask, expected] of [
    ["a role in no JSON", 500, give(bench, none, one, "{"), {}],
    ["a role in no JSON of no member", 400, give(bench, none, id("usr", 1), "{"), {}],
    ["a role with an empty key", 400, give(bench, "", one, "manager"), interrupted],
    ["a role that is null", 400, give(bench, none, one, { roleKey: null }), invalid],
    ["a role in null", 400, give(bench, none, one, "null"), invalid],
    ["a role in a list", 400, give(bench, none, one, ["manager"]), invalid],
    ["a role that is a number", 400, give(bench, none, one, { roleKey: 7 }), invalid],
    ["a role nobody knows", 400, give(bench, none, one, "clerk"), invalid],
    ["a role nobody may give", 400, give(bench, none, one, "platform-admin"), invalid],
    ["a role and more", 400, give(bench, none, one, { roleKey: "manager", status: "active" }), invalid],
    ["no role", 403, give(bench, none, one, {}), forbidden],
    ["a role above their own", 409, give(bench, none, one, "owner", "manager"), isGone],
    ["a role of who is gone", 409, give(bench, none, gone, "viewer"), isGone],
    ["a role by a stranger", 403, give(bench, none, one, "manager", "stranger"), forbidden],
    ["a role of a stranger", 403, give(bench, none, id("mbr", 3), "viewer"), forbidden],
    ["a role of who has no history", 503, give(bench, none, id("mbr", 2), "manager"), unknown],
    ["the id of a user, revoked", 400, revoke(bench, "", id("usr", 1)), {}],
    ["an id that is too long, revoked", 400, revoke(bench, none, `mbr_${"1".repeat(97)}`), invalid],
    ["an empty key, revoked", 400, revoke(bench, "", one, "owner", "{"), interrupted],
    ["nobody, revoked", 503, revoke(bench, none, member.nobody), unknown],
    ["who is above them, revoked", 403, revoke(bench, none, gone, "manager"), forbidden],
    ["who is above them, back", 403, reinstate(bench, none, gone, "manager"), forbidden],
    ["the id of a user, back", 400, reinstate(bench, none, id("usr", 1)), {}],
    ["a key of another kind, back", 400, reinstate(bench, id("att", 1), one), interrupted],
    ["who never left, back", 409, reinstate(bench, none, one), isOver],
    ["nobody, back", 503, reinstate(bench, none, member.nobody), unknown],
  ] as const)
    await same(bench, name, status, ask, expected);
  for (const query of [changing(one), revoking(one), reinstating(one), changing(member.nobody), revoking(id("usr", 1))])
    await same(bench, `what came of nothing: ${query}`, 200, look(bench, none, query), nothing);
  const after = await events(bench);
  compare.note("changes of members that are refused", after === before ? null : `stored ${after - before}`);

  const [first, revokes, returns] = ["m-1st", "m-gone", "m-back"].map(keyOf) as [string, string, string];
  const given = await same(bench, "another role", 200, give(bench, first, one, " manager\u00a0"), isNew);
  is(bench, "another role", given, 2, "active");
  for (const door of ["front", "back"] as const) {
    await same(bench, `another role, again, ${door}`, 200, give(bench, first, one, "manager"), isOld, door);
    await same(bench, `the same key for a third role, ${door}`, 409, give(bench, first, one, "viewer"), another, door);
    const other = give(bench, first, member.wren, "manager");
    await same(bench, `the same key for another member, ${door}`, 403, other, forbidden, door);
    await same(bench, `the same key to revoke them, ${door}`, 403, revoke(bench, first, one), forbidden, door);
    for (const [who, expected] of [
      ["owner", isOld],
      [managingAgent as CallerName, isOld],
      ["agent", nothing],
      ["manager", nothing],
      ["stranger", nothing],
    ] as const) {
      const asks = look(bench, first, changing(one), who);
      await same(bench, `what came of it, to ${who}, ${door}`, 200, asks, expected, door);
    }
    for (const query of [changing(member.wren), revoking(one), reinstating(one)])
      await same(bench, `what came of ${query}, ${door}`, 200, look(bench, first, query), nothing, door);
  }

  const quietly = async (name: string, word: string, change: (key: string) => Ask, version: number, status: string) => {
    const stored = await events(bench);
    is(bench, name, await same(bench, name, 200, change(keyOf(word)), isNew), version, status);
    compare.note(name, (await events(bench)) === stored + 1 ? null : "is more than a receipt");
    await same(bench, `${name}, again`, 200, change(keyOf(word)), isOld, "back");
  };
  await quietly("the role they have", "m-same", (key) => give(bench, key, one, "manager"), 2, "active");
  const lower = give(bench, keyOf("m-low"), one, "viewer", "manager");
  is(bench, "a role by a manager", await same(bench, "a role by a manager", 200, lower, isNew, "back"), 3, "active");
  const unread = revoke(bench, revokes, one, "owner", "{");
  is(bench, "revoked", await same(bench, "revoked", 200, unread, isNew), 4, "revoked");
  await same(bench, "revoked, again", 200, revoke(bench, revokes, one), isOld, "back");
  await quietly("revoked twice", "m-gon2", (key) => revoke(bench, key, one), 4, "revoked");
  await same(bench, "a role once revoked", 409, give(bench, none, one, "viewer"), isGone);
  is(bench, "back", await same(bench, "back", 200, reinstate(bench, returns, one), isNew, "back"), 5, "active");
  await same(bench, "back, again", 200, reinstate(bench, returns, one), isOld);
  await quietly("back twice", "m-bac2", (key) => reinstate(bench, key, one), 5, "active");
  const left = await same(bench, "revoked once more", 200, revoke(bench, keyOf("m-gon3"), one, "manager"), isNew);
  is(bench, "revoked once more", left, 6, "revoked");
  const late = await same(bench, "back once more", 200, reinstate(bench, keyOf("m-bac3"), one), isNew, "back");
  is(bench, "back once more", late, 7, "active");
  for (const [name, word, query] of [
    ["their first role", "m-1st", changing(one)],
    ["the role they had", "m-same", changing(one)],
    ["their end", "m-gone", revoking(one)],
    ["their second end", "m-gon2", revoking(one)],
    ["their return", "m-back", reinstating(one)],
    ["their second return", "m-bac2", reinstating(one)],
  ] as const)
    is(
      bench,
      name,
      await same(bench, `what came of ${name}`, 200, look(bench, keyOf(word), query), isOld),
      7,
      "active",
    );

  const relay = { relayed: true };
  for (const [name, change] of [
    ["a role", give(bench, null, one, "fulfillment")],
    ["an end", revoke(bench, null, one)],
    ["a return", reinstate(bench, null, one)],
  ] as const) {
    await bench.sync();
    await compare.same(`${name} without a key`, 200, change, relay);
  }
  await bench.sync();
  for (const path of [members, `${members}/${one}`]) await compare.same(`${path} after all`, 200, at(path, "owner"));
}

export async function changers(bench: Bench) {
  const one = await joined(bench, 72, "viewer");
  for (const [n, [name, caller]] of Object.entries(bench.fixture.callers).entries()) {
    const who = name as CallerName;
    const key = keyOf(`m-w${n}`);
    const status = refusal(caller, "memberships.manage") ?? (elsewhere.includes(name) ? 403 : 200);
    const ask = give(bench, key, one, n % 2 === 0 ? "fulfillment" : "viewer", who);
    await same(bench, `a role by ${name}`, status, ask, status === 200 ? isNew : {});
    const seen = look(bench, key, changing(one), who);
    const expected = status === 200 ? isOld : caller.may === null ? {} : nothing;
    await same(bench, `what came of it, to ${name}`, caller.may === null ? 401 : 200, seen, expected);
  }
}

/** An account has none of its other owners while `during` runs. */
async function alone(bench: Bench, owners: readonly string[], during: () => Promise<void>) {
  await everywhere(
    bench,
    `UPDATE identity_memberships SET status = 'held'
      WHERE account_id = $1 AND role_key = 'owner' AND status = 'active' AND membership_id <> ALL($2)`,
    [accounts.owner, owners],
  );
  await during();
  await everywhere(bench, "UPDATE identity_memberships SET status = 'active' WHERE status = 'held'");
}

const audited = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

export async function lasting(bench: Bench) {
  const [one, other] = [await joined(bench, 73, "owner"), await joined(bench, 74, "owner")];
  const none = keyOf("m-lnon");
  const ends = revoke(bench, none, one);
  await same(bench, "an owner's end before they are applied", 503, ends, unknown);
  await bench.sync();
  await alone(bench, [one, other], async () => {
    const before = await events(bench);
    await doubted(bench, projection, (name) => same(bench, `an owner's end ${name}`, 503, ends, unknown));
    const after = await events(bench);
    bench.compare.note("owners nobody can count", after === before ? null : `stored ${after - before}`);

    const first = await same(bench, "an owner's end", 200, revoke(bench, keyOf("m-l1"), one), isNew);
    is(bench, "an owner's end", first, 2, "revoked");
    const last = revoke(bench, keyOf("m-l2"), other);
    await same(bench, "the last owner's end before that is applied", 503, last, unknown);
    await bench.sync();
    for (const door of ["front", "back"] as const) {
      await same(bench, `the last owner's end, ${door}`, 409, last, isLast, door);
      const less = give(bench, keyOf("m-l3"), other, "manager");
      await same(bench, `another role of the last owner, ${door}`, 409, less, isLast, door);
    }
    await same(bench, "what came of the last owner's end", 200, look(bench, keyOf("m-l2"), revoking(other)), nothing);
    await same(bench, "the last owner stays one", 200, give(bench, keyOf("m-l4"), other, " owner "), isNew);
    await same(bench, "the end of who is gone", 200, revoke(bench, keyOf("m-l5"), one), isNew);
    await same(bench, "an owner is back", 200, reinstate(bench, keyOf("m-l6"), one), isNew, "back");
    await bench.sync();
    const second = await same(bench, "one of two", 200, give(bench, keyOf("m-l3"), other, "manager"), isNew);
    is(bench, "one of two", second, 2, "active");
    await bench.sync();
    await same(bench, "the last of them", 409, give(bench, keyOf("m-l7"), one, "viewer"), isLast);
  });

  // An account that is closed needs no owner.
  const theirs = await joined(bench, 75, "owner", accounts.platform);
  await bench.sync();
  const house = revoke(bench, keyOf("m-l8"), theirs, "platform admin");
  await same(bench, "the owner of an account without a history", 503, house, unknown);
  const account = accounts.platform;
  const created = { accountId: account, name: "House", accountType: "business", displayName: "House" };
  for (const side of sides)
    await tell(bench.databases.on(side, "identity"), "account", account, [["created", created]]);
  await same(bench, "the only owner of an account", 409, house, isLast);
  for (const side of sides)
    await createPostgresEventStore({ pool: bench.databases.on(side, "identity") }).appendToStream({
      streamId: `identity.account-${account}`,
      expectedVersion: 1,
      context: audited,
      events: [{ eventType: "identity.account.closed", payload: {} as JsonObject }],
    });
  await same(bench, "the only owner of a closed account", 200, house, isNew);
  await same(bench, "the only owner of a closed account, again", 200, house, isOld, "back");
  await bench.sync();
}

/** Marketplace was given a grant that rests on this. */
export async function relied({ databases }: Bench, key: string) {
  for (const side of sides) {
    const consumer = storeIdentity("marketplace");
    const routes = [{ identity: consumer, pool: databases.on(side, "marketplace") }];
    const source = await createIdentityOwnerEpochs(databases.on(side, "identity"), routes).source();
    await source.registerConsumer(key, consumer);
  }
}

/** Marketplace is without one of its tables while `during` runs. */
export async function without({ databases }: Bench, table: string, during: () => Promise<unknown>) {
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename(table, `${table}_away`);
  await during();
  await rename(`${table}_away`, table);
}

export async function bound(bench: Bench) {
  const { compare } = bench;
  const one = await joined(bench, 76, "viewer");
  await relied(bench, `membership/${one}`);
  await same(bench, "a member others rely on", 200, give(bench, keyOf("m-b0"), one, "manager"), isNew);
  for (const [table, word, ask, query, version] of [
    ["event_configuration_guard_history", "m-b1", revoke(bench, keyOf("m-b1"), one), revoking(one), 3],
    ["event_configuration_store_identity", "m-b2", reinstate(bench, keyOf("m-b2"), one), reinstating(one), 4],
  ] as const) {
    const before = await events(bench);
    await without(bench, table, async () => {
      for (const door of ["front", "back"] as const) {
        await same(bench, `a change without ${table}, ${door}`, 409, ask, overtaken, door);
        const seen = look(bench, keyOf(word), query);
        await same(bench, `what came of it without ${table}, ${door}`, 200, seen, nothing, door);
      }
    });
    const after = await events(bench);
    compare.note(`a change without ${table}`, after === before ? null : `stored ${after - before}`);
    const told = await same(bench, `a change with ${table} again`, 200, ask, isNew);
    is(bench, `a change with ${table} again`, told, version, version === 3 ? "revoked" : "active");
    await same(bench, `a change with ${table} again, twice`, 200, ask, isOld, "back");
  }
}

export async function marred(bench: Bench) {
  const [one, key] = [await joined(bench, 77, "viewer"), keyOf("m-brk")];
  const ask = give(bench, key, one, "manager");
  await same(bench, "a role before the damage", 200, ask, isNew);
  const both = async (name: string, expected: Partial<Told>, status: number) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `a role with ${name}, ${door}`, status, ask, expected, door);
      await same(bench, `what came of it with ${name}, ${door}`, 200, look(bench, key, changing(one)), expected, door);
    }
  };
  for (const [name, what, column, value] of [
    ["a receipt of no event", "receipt", "payload", "jsonb_set(payload, '{events}', '[]')"],
    ["a receipt of another", "receipt", "payload", `jsonb_set(payload, '{result,id}', '"${member.wren}"')`],
    ["a receipt of another version", "receipt", "payload", "jsonb_set(payload, '{committedVersion}', '1')"],
    ["another role", "name", "payload", `payload || '{"roleKey": "owner"}'`],
    ["the role they had", "name", "payload", `payload || '{"roleKey": "viewer"}'`],
    ["a role nobody knows", "name", "payload", `payload || '{"roleKey": "clerk"}'`],
    ["more to say", "name", "payload", `payload || '{"why": "x"}'`],
    ["an event nobody knows", "name", "event_type", "'identity.membership.moved'"],
    ["a second beginning", "name", "event_type", "'identity.membership.granted'"],
  ] as const)
    await broken(bench, what, column, value, () => both(name, unknown, 503));
  await both("nothing broken", isOld, 200);
}

export async function stalled(bench: Bench) {
  const one = await joined(bench, 78, "viewer");
  const key = keyOf("m-held");
  const ask = give(bench, key, one, "manager");
  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  for (const [name, stream] of [
    ["a member", `identity.membership-${one}`],
    ["an account", `identity.account-${accounts.owner}`],
  ] as const) {
    await blocking(bench, row(stream), () => same(bench, `${name} that is held for long`, 409, ask, overtaken));
    await align(bench);
  }
  const lock = (sql: string, name: string) => (client: PgPoolClient) => client.query(sql, [name]);
  const scope = lock(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))",
    JSON.stringify(["identity", "tnt_identity", "account", accounts.owner]),
  );
  const epoch = lock(
    "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))",
    `membership/${one}`,
  );
  for (const [name, hold] of [
    ["their account is locked", scope],
    ["what rests on them is locked", epoch],
  ] as const)
    await blocking(bench, hold, () => same(bench, `a role while ${name} for long`, 503, ask, unknown));
  await same(bench, "what came of a member that was held", 200, look(bench, key, changing(one)), nothing);
  await blocking(bench, scope, async (release) => {
    const answer = same(bench, "a role while their account is locked for a moment", 200, ask, isNew);
    await waiting(bench);
    await release();
    await answer;
  });
}

export async function lost(bench: Bench) {
  const journal = (one: string): Caught => ({
    table: "event_configuration_guard_history",
    on: "BEFORE INSERT ON event_configuration_guard_history",
    when: `NEW.key = 'membership/${one}'`,
  });
  for (const [n, word, write, isStored] of [
    [80, "m-x0", journal(id("mbr", 80)), false],
    [81, "m-x1", inserted(receipt), false],
    [82, "m-x2", inserted(roleChanged), false],
    [83, "m-x3", committing(roleChanged), true],
  ] as const) {
    const one = await joined(bench, n, "viewer");
    const key = keyOf(word);
    const ask = give(bench, key, one, "manager");
    await struck(bench, word, write, isStored, { key, ask, query: changing(one) });
  }
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function rush(bench: Bench) {
  const { compare, databases } = bench;
  const count = async (streams: readonly string[], type: string) => {
    const sql = "SELECT event_id FROM event_store_events WHERE stream_id = ANY($1) AND event_type = $2";
    const names = streams.map((one) => `identity.membership-${one}`);
    return (await databases.on("native", "identity").query(sql, [names, type])).rows.length;
  };
  const [one, other] = [await joined(bench, 90, "viewer"), await joined(bench, 91, "viewer")];
  const key = randomUUID();
  for (const [name, asked, type, asks] of [
    ["many revoke one", one, revoked, Array.from({ length: crowded }, () => revoke(bench, randomUUID(), one))],
    [
      "one role many times",
      other,
      roleChanged,
      Array.from({ length: crowded }, () => give(bench, key, other, "manager")),
    ],
  ] as const) {
    const answers = await atOnce(bench, name, [200, 409, 503], asks);
    const made = answers.filter(({ status, json }) => status === 200 && json<Told>().newlyCommitted === true).length;
    compare.note(name, made > 0 ? null : "nobody was first");
    for (const ask of asks) await compare.alone(`${name}, after all`, "native", ask, "front", 200);
    const stored = await count([asked], type);
    compare.note(name, stored === 1 ? null : `stored ${stored}`);
  }

  const last = [await joined(bench, 92, "owner"), await joined(bench, 93, "owner")];
  await bench.sync();
  await alone(bench, last, async () => {
    const asks = Array.from({ length: crowded }, (_, n) => revoke(bench, randomUUID(), last[n % 4 < 2 ? 0 : 1]!));
    await atOnce(bench, "both owners at once", [200, 409, 503], asks);
    await bench.sync();
    for (const ask of asks) await compare.alone("both owners, after all", "native", ask, "front");
    const ended = await count(last, revoked);
    compare.note("both owners at once", ended === 1 ? null : `${ended} of them are gone`);
  });
}
