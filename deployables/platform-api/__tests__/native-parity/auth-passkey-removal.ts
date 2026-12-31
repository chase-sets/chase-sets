import { createHash } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { PlatformApiContextName } from "../../src/config";
import { manages } from "./auth-fixtures";
import {
  asks,
  did,
  fails,
  revoking,
  signedOutBeneath,
  somebody,
  type By,
  type Did,
  type Somebody,
} from "./auth-password-change";
import { passkeys as list } from "./auth-reads";
import { committing, refused } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import { holding, strike, trap, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";
import { tell } from "./identity-fixtures";
import { ago, day } from "./times";

const doors = ["front", "back"] as const satisfies readonly Door[];
const code = (text: string) => `"code":"${text}"`;
const onlyWay = code("last_sign_in_method");
const own = code("session_required");
const google = "google";

/** From a page of ours. */
const removing = (bench: Bench, by: By, passkey: string): Ask =>
  asks(bench, `${list}/${encodeURIComponent(passkey)}/remove`, by, {});

/** What a company calls somebody, which is in no log. */
let subjects = 0;
const subject = () => `sub-ject-${(subjects += 1)}-of-google`;
const linked = (providerSubject: string | number, more: JsonObject = {}): JsonObject => ({
  providerName: google,
  providerSubject,
  email: "linked@example.test",
  linkedAt: "2026-12-01T00:00:00.000Z",
  ...more,
});

/** So many passkeys are left, and both hosts say the same of them. */
export async function has(bench: Bench, name: string, who: Somebody, left: number) {
  const { native } = await bench.compare.same(name, 200, bench.at(list, "nobody", { headers: who.headers }));
  const { items } = native.json<{ items: readonly unknown[] }>();
  bench.compare.note(name, items.length === left ? null : `has ${items.length} passkeys, not ${left}`);
}

/** Done, and so many other sign-ins ended with it. */
async function removed(bench: Bench, name: string, ask: Ask, ended: number, door?: Door) {
  const { native } = await bench.compare.same(name, 200, ask, { door });
  bench.compare.note(name, native.text === `{"endedSessionCount":${ended}}` ? null : `is ${native.text.slice(0, 200)}`);
}

export async function removals(bench: Bench) {
  const { compare } = bench;
  for (const door of doors) {
    const who = await somebody(bench, { passkeys: 2, others: 2, chooses: true, reached: [true, false] });
    const [one, other] = who.passkeys.map((passkey) => removing(bench, who, passkey));
    await removed(bench, `one of two, ${door}`, one!, 2, door);
    await has(bench, `one of two, ${door}`, who, 1);
    await did(bench, `one of two, ${door}`, who, [2, 2, 0]);
    for (const [n, headers] of who.others.entries())
      await compare.same(`one of two, sign-in ${n}`, 401, bench.at(list, "nobody", { headers }), { door });
    // Nothing applies the events here, so those that ended are still listed.
    await removed(bench, `the other one, ${door}`, other!, 2, door);
    await has(bench, `the other one, ${door}`, who, 0);
    await did(bench, `the other one, ${door}`, who, [4, 2, 1]);
    await removed(bench, `the other one again, ${door}`, other!, 2, door);
    await did(bench, `the other one again, ${door}`, who, [4, 2, 1]);
  }
  for (const [name, how, recorded] of [
    ["with a link to their address left", { has: "none", passkeys: 1 }, 1],
    ["with a password left", { isUnconfirmed: true, passkeys: 1 }, 1],
    ["with another passkey left", { has: "none", isUnconfirmed: true, passkeys: 2 }, 0],
  ] as const) {
    const who = await somebody(bench, how);
    await removed(bench, name, removing(bench, who, who.passkeys[0]!), 0);
    await did(bench, name, who, [1, 0, recorded]);
  }

  // One that is not theirs is as one that is gone: it stays, and all else is done.
  const theirs = await somebody(bench, { passkeys: 1 });
  for (const [name, passkey] of [
    ["somebody else's", theirs.passkeys[0]!],
    ["one nobody has", id("pky", 999_999)],
    ["one with a slash and a space", "a/b c"],
    ["one in other letters", "\u00e9\u{1f0a1}"],
  ] as const) {
    const who = await somebody(bench, { passkeys: 1, others: 1 });
    await removed(bench, name, removing(bench, who, passkey), 1);
    await has(bench, name, who, 1);
    await did(bench, name, who, [0, 1, 0]);
  }
  await has(bench, "whose it is", theirs, 1);
  const none = await somebody(bench, { others: 1 });
  await removed(bench, "without a passkey", removing(bench, none, id("pky", 1)), 1);
  await did(bench, "without a passkey", none, [0, 1, 0]);

  // Identity refuses once everything of Auth's is stored.
  const stranger = await somebody(bench, { known: "not at all", others: 1, passkeys: 1 });
  const refusedLate = removing(bench, stranger, stranger.passkeys[0]!);
  for (const when of ["once", "again"]) await fails(bench, `somebody Identity does not know, ${when}`, refusedLate);
  await has(bench, "somebody Identity does not know", stranger, 0);
  await did(bench, "somebody Identity does not know", stranger, [1, 1, 0]);
}

export async function removalsRefused(bench: Bench) {
  const { compare, fixture } = bench;
  const late = await somebody(bench, { isLate: true, others: 1, passkeys: 2 });
  const passkey = late.passkeys[0]!;
  for (const door of doors)
    await refused(bench, `late, ${door}`, 403, code("recent_sign_in_required"), removing(bench, late, passkey), door);
  for (const by of ["checkout guest", "agent"] as const)
    await refused(bench, `by the ${by}`, 403, own, removing(bench, by, passkey));
  await refused(bench, "by an agent of theirs", 403, own, removing(bench, { headers: manages }, passkey));
  for (const [name, caller] of Object.entries(fixture.callers))
    if (caller.may === null) await compare.same(`by ${name}`, 401, removing(bench, name as CallerName, passkey));
  await has(bench, "late", late, 2);
  await did(bench, "late", late, [0, 0, 0]);

  for (const [name, how] of [
    ["no password and no confirmed address", { has: "none", isUnconfirmed: true }],
    ["a password that was set aside", { isUnconfirmed: true, row: { set_aside_at: ago(day) } }],
    ["a password without an address", { hasNoAddress: true }],
  ] as const)
    for (const door of doors) {
      const who = await somebody(bench, { ...how, others: 1, passkeys: 1 });
      await refused(bench, `${name}, ${door}`, 409, onlyWay, removing(bench, who, who.passkeys[0]!), door);
      await has(bench, `${name}, ${door}`, who, 1);
      await did(bench, `${name}, ${door}`, who, [0, 0, 0]);
    }
  // Another passkey is asked for with an address too.
  const unread = await somebody(bench, { hasNoAddress: true, passkeys: 2 });
  await refused(bench, "without an address", 409, onlyWay, removing(bench, unread, unread.passkeys[0]!));
  await has(bench, "without an address", unread, 2);
  const ends = await somebody(bench, { passkeys: 1, others: 1 });
  await signedOutBeneath(bench, "signed out meanwhile", ends, removing(bench, ends, ends.passkeys[0]!));
  await has(bench, "signed out meanwhile", { ...ends, headers: ends.others[0]! }, 1);
  const who = await somebody(bench, { passkeys: 1 });
  await fails(bench, "one no table holds", removing(bench, who, "a\u0000b"));
}

/** A login with a company is a way in as long as Identity says that it is theirs. */
export async function loginsLeft(bench: Bench) {
  const { compare, databases } = bench;
  // Nothing else lets them in.
  const alone = { has: "none", isUnconfirmed: true, passkeys: 1 } as const;
  const claims = async (name: string, wanted: string) => {
    const count = `SELECT concat_ws(' ', count(*) FILTER (WHERE event_type LIKE '%.claimed'),
        count(*) FILTER (WHERE event_type LIKE '%.repair-required'),
        count(*) FILTER (WHERE event_type LIKE '%.caught-up')) AS row
      FROM event_store_events WHERE stream_id LIKE 'identity.social-login-ownership-%'`;
    const { rows } = await databases.on("native", "identity").query<{ row: string }>(count);
    compare.note(name, rows[0]!.row === wanted ? null : `left ${rows[0]!.row} claims, not ${wanted}`);
  };
  const lets = async (name: string, who: Somebody, door: Door = "front") => {
    await removed(bench, name, removing(bench, who, who.passkeys[0]!), 0, door);
    await did(bench, name, who, [1, 0, 1]);
  };
  const keeps = async (name: string, who: Somebody, door: Door = "front") => {
    await refused(bench, name, 409, onlyWay, removing(bench, who, who.passkeys[0]!), door);
    await did(bench, name, who, [0, 0, 0]);
  };

  // Who has no login that counts is not asked about, and nobody looks at the links.
  const [first, second, third, fourth, fifth] = [subject(), subject(), subject(), subject(), subject()];
  const owner = await somebody(bench, { ...alone, links: [linked(first)], logins: [linked(first)] });
  await keeps("without a login", await somebody(bench, alone));
  const off = linked(first, { providerName: "facebook" });
  await keeps("a company that is off", await somebody(bench, { ...alone, links: [off] }));
  await claims("nobody was asked about", "0 0 0");
  await lets("a login of theirs", owner);
  await claims("a login of theirs", "1 0 1");
  const spaced = { ...alone, links: [linked(` ${second}\u00a0`)], logins: [linked(second)] };
  await lets("a login written otherwise", await somebody(bench, spaced), "back");
  await claims("a login written otherwise", "2 0 2");

  // What Auth has of a login does not say whose it is.
  await keeps("a login nobody has", await somebody(bench, { ...alone, links: [linked(subject())] }));
  await keeps("a login somebody else has", await somebody(bench, { ...alone, links: [linked(first)] }), "back");
  await claims("logins that are somebody else's", "2 0 2");

  // A second person linked to it ends it for both.
  await somebody(bench, { logins: [linked(first)] });
  await keeps("a login of two", await somebody(bench, { ...alone, links: [linked(first)] }));
  await claims("a login of two", "2 1 3");
  const both = { ...alone, links: [linked(third)], logins: [linked(third)] };
  const elsewhere = linked(third, { providerName: "facebook" });
  const one = await somebody(bench, { ...both, logins: [linked(third), elsewhere] });
  const other = await somebody(bench, both);
  await keeps("a new login of two", one);
  await keeps("a new login of two, the other one", other, "back");
  await claims("a new login of two", "3 2 4");
  const more = { links: [linked(third), linked(fourth)], logins: [linked(fourth)] };
  await lets("a login of two and one of theirs", await somebody(bench, { ...alone, ...more }));

  // From before a first proof.
  const before = { proven: "2026-12-02T00:00:00.000Z", links: [linked(fifth)], logins: [linked(fifth)] };
  await keeps("a login from before", await somebody(bench, { ...alone, ...before }));
  const longest = linked("\u{1f0a1}".repeat(256));
  await lets("a login with the longest name", await somebody(bench, { ...alone, links: [longest], logins: [longest] }));
  for (const [name, providerSubject] of [
    ["a login that is a number", 7],
    ["a login without a name", " "],
    ["a login with too long a name", "x".repeat(513)],
  ] as const) {
    const who = await somebody(bench, { ...alone, links: [linked(providerSubject)] });
    await fails(bench, name, removing(bench, who, who.passkeys[0]!));
    await did(bench, name, who, [0, 0, 0]);
  }

  // More links than are read at once. The last one is of two.
  const many = Array.from({ length: 501 }, () => linked(subject()));
  await somebody(bench, { logins: many });
  const last = await somebody(bench, { ...alone, links: [many[500]], logins: [many[500]!] });
  await keeps("the last of many logins", last);
  const damaged = subject();
  const key = createHash("sha256").update(`${google}:${damaged}`).digest("hex");
  const payload = { userId: last.user, providerName: google, linkKey: "another" };
  for (const side of sides)
    await tell(databases.on(side, "identity"), "social-login-ownership", key, [["claimed", payload]]);
  const lost = await somebody(bench, { ...alone, links: [linked(damaged)] });
  await fails(bench, "a login whose owner cannot be read", removing(bench, lost, lost.passkeys[0]!));
  await did(bench, "a login whose owner cannot be read", lost, [0, 0, 0]);
}

const passkeys = "identity_passkey_credentials";
const gone: Caught = { table: passkeys, on: `BEFORE DELETE ON ${passkeys}`, when: "true" };
const events = "event_store_events";
const stores = (type: string): Caught => ({
  table: events,
  on: `BEFORE INSERT ON ${events}`,
  when: `NEW.event_type = 'identity.${type}'`,
});
const disabled = stores("user.auth-method-disabled");
const claiming = stores("social-login-ownership.caught-up");

/** The host dies at each step of a removal, and the same request finishes it. */
export async function lostRemovals(bench: Bench) {
  const { compare, databases } = bench;
  const commit = { kind: "CONSTRAINT", on: `AFTER DELETE ON ${passkeys} DEFERRABLE INITIALLY DEFERRED` } as const;
  for (const [name, context, dies, isStored, fails, left] of [
    ["before it is removed", "auth", gone, false, gone, [0, 0, 0]],
    ["once it is removed", "auth", { ...gone, ...commit }, true, revoking, [1, 0, 0]],
    ["before Identity knows of it", "identity", disabled, false, disabled, [1, 2, 0]],
    ["before the answer", "identity", committing(disabled), true, null, [1, 2, 1]],
  ] as const satisfies readonly (readonly [string, PlatformApiContextName, Caught, boolean, Caught | null, Did])[]) {
    const who = await somebody(bench, { others: 2, chooses: true, passkeys: 1 });
    const ask = removing(bench, who, who.passkeys[0]!);
    const undo = fails && (await trap(databases.on("typescript", context), true, fails));
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", fails ? 500 : 200);
    await undo?.();
    await strike(bench, context, name, ask, dies, isStored);
    // The other side took a position for each sign-in that it could not end.
    const skip = `SELECT nextval('${events}_global_position_seq') FROM generate_series(1, 2)`;
    if (fails === revoking) await databases.on("native", context).query(skip);
    await did(bench, `${name}, lost`, who, left);
    await removed(bench, `${name}, again`, ask, 2);
    await has(bench, `${name}, again`, who, 0);
    await did(bench, `${name}, again`, who, [1, 2, 1]);
  }

  // Whose a login is, is found out again.
  const login = linked(subject());
  const who = await somebody(bench, { has: "none", isUnconfirmed: true, passkeys: 1, links: [login], logins: [login] });
  const ask = removing(bench, who, who.passkeys[0]!);
  const undo = await trap(databases.on("typescript", "identity"), true, claiming);
  await compare.alone("before a login is claimed, on the other side", "typescript", ask, "front", 500);
  await undo();
  await strike(bench, "identity", "before a login is claimed", ask, claiming, false);
  await did(bench, "before a login is claimed, lost", who, [0, 0, 0]);
  await removed(bench, "before a login is claimed, again", ask, 0);
  await did(bench, "before a login is claimed, again", who, [1, 0, 1]);

  // One that is added while Identity is told that none is left is told after it.
  const adds = await somebody(bench, { passkeys: 1 });
  const next = {
    credential_id: id("pky", 800_001),
    user_id: adds.user,
    external_credential_id: "added-meanwhile",
    label: "",
    public_key: "none",
    created_at: ago(day),
    updated_at: ago(day),
  };
  for (const side of sides) {
    const identity = databases.on(side, "identity");
    const free = await trap(identity, false, disabled);
    const answers: Promise<unknown>[] = [];
    await holding(identity, async (caught) => {
      const last = removing(bench, adds, adds.passkeys[0]!);
      answers.push(compare.alone(`one that is added meanwhile, ${side}`, side, last, "front", 200));
      await caught();
      await insert(databases.on(side, "auth"), passkeys, next);
    });
    await Promise.all(answers);
    await free();
  }
  await has(bench, "one that is added meanwhile", adds, 1);
  await did(bench, "one that is added meanwhile", adds, [1, 0, 3]);
}

/** What both stored of all that, beside what is compared of a change of passwords. */
export async function storedRemovals({ compare, databases, hosts }: Bench) {
  const lookups = "SELECT to_jsonb(row)::text AS row FROM identity_passkey_lookup row ORDER BY credential_id";
  const left = await compare.rows("what passkeys are looked up by", (side) => databases.on(side, "auth"), lookups);
  compare.note("what passkeys are looked up by", left > 0 ? null : "none");
  // Identity is asked in a span of its own by the TypeScript, and in the request's by the native host.
  const claims = `SELECT (to_jsonb(row) - 'span_id' - 'parent_span_id')::text AS row FROM ${events} row
    WHERE stream_id LIKE 'identity.social-login-ownership-%' ORDER BY global_position`;
  const told = await compare.rows("whose each login is", (side) => databases.on(side, "identity"), claims);
  compare.note("whose each login is", told > 500 ? null : "are too few");
  // None of what Auth asks for ends what was granted, so nothing is closed in Identity.
  for (const [table, key] of [
    ["event_configuration_guard_history", "role, key, sequence"],
    ["event_configuration_journal_heads", "role, key"],
  ] as const) {
    const closed = `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`;
    await compare.rows(`${table} of Identity`, (side) => databases.on(side, "identity"), closed);
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of ["sub-ject-", "A passkey was removed", "linked@example.test"])
      compare.note(name, text.includes(secret) ? "hold something of a removal" : null);
}

/** Many at once, half of them at either host. */
export async function rushOfRemovals(bench: Bench) {
  const { compare } = bench;
  // One of these stays, whichever it is, because nothing else lets them in. Two that end the same sign-in at once
  // are told so, and Identity refuses whoever comes second.
  const who = await somebody(bench, { has: "none", isUnconfirmed: true, others: 3, passkeys: 8 });
  const all = who.passkeys.map((passkey) => removing(bench, who, passkey));
  const answers = await atOnce(bench, "all passkeys at once", [200, 409], all);
  const kept = answers.filter(({ text }) => text.includes(onlyWay)).length;
  compare.note("all passkeys at once", kept === 1 ? null : `${kept} were the only way`);
  const asked = bench.at(list, "nobody", { headers: who.headers });
  const left = await compare.alone("all passkeys at once", "native", asked, "front", 200);
  const { items } = left.json<{ items: readonly unknown[] }>();
  compare.note("all passkeys at once", items.length === 1 ? null : `leave ${items.length}`);
  await did(bench, "all passkeys at once", who, [7, 3, 0]);

  // One of them many times is removed once. All of them can be told that a sign-in was just ended by another, and
  // then the next one finishes it.
  const same = await somebody(bench, { others: 3, passkeys: 1 });
  const repeated = Array.from({ length: 8 }, () => removing(bench, same, same.passkeys[0]!));
  await atOnce(bench, "one passkey, many times", [200, 409, 500], repeated);
  await compare.alone("one passkey, once more", "native", repeated[0]!, "front", 200);
  await did(bench, "one passkey, many times", same, [1, 3, 1]);

  // Many who ask about a login nobody has looked at yet.
  const login = linked(subject());
  const how = { has: "none", isUnconfirmed: true, passkeys: 4, links: [login] } as const;
  const owner = await somebody(bench, { ...how, logins: [login] });
  const asks = owner.passkeys.map((passkey) => removing(bench, owner, passkey));
  await atOnce(bench, "a login many ask about", [200, 500], asks);
  for (const ask of asks) await compare.alone("a login many ask about, once more", "native", ask, "front", 200);
  await did(bench, "a login many ask about", owner, [4, 0, 1]);
}
