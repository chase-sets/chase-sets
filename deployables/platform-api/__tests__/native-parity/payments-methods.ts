import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { method } from "./payments-fixtures";
import { expected, methods } from "./payments-reads";
import { ago, day } from "./times";
import { crowded, deaths, times, writesIn, type Death } from "./writes";

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{ instrument_id: string; readiness: string; is_default: boolean }>;
type Event = Readonly<{ eventType: string; payload: Readonly<Record<string, JsonValue>> }>;

const { align, stored, dies, leaves, crowd, gaps } = writesIn("payments");

const kind = "payments.saved-checkout-instrument-attempt";
export const started = `${kind}.started.v1`;
export const completed = `${kind}.completed.v1`;
export const published = "payments.checkout-affordances-published";
/** A change is begun, told and done. */
const events = 3;

export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const saved = (n: number) => id("sci", n);
/** The id a caller gives a change. */
export const attempt = (n: number) => `0f4c1b1e-7f1a-4a5e-9b1c-${String(n).padStart(12, "0")}`;
const path = (one: string) => `${methods}/${one}/default`;
export const choose = (
  { at }: Bench,
  one: string,
  n: number,
  caller: CallerName = "owner",
  account: string = accounts.owner,
) => at(path(one), caller, { method: "POST", body: { accountId: account, attemptId: attempt(n) } });

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "payments").query(sql, [...values]);
};
const put = async ({ databases }: Bench, row: Row) => {
  for (const side of sides) await insert(databases.on(side, "payments"), "payments_saved_checkout_instruments", row);
};
const remove = (bench: Bench, one: string) =>
  everywhere(
    bench,
    "UPDATE payments_saved_checkout_instruments SET readiness = 'removed', is_default = false, removed_at = $2 WHERE instrument_id = $1",
    [one, ago(day)],
  );

/** One change, which chooses what it names, and what the account's page then says. */
async function chosen(bench: Bench, name: string, ask: Ask, one: string, door: "front" | "back" = "front") {
  const { native } = await bench.compare.same(name, 200, ask, { door });
  expected(bench, name, native, () => native.json<Told>().instrument_id, one);
  return native;
}

/** Who may choose, and what is refused before anything is stored. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const before = await stored(bench);
  await everyCaller(bench, "orders.manage", [["POST", path(saved(1)), 409]]);
  const ask = (one: string, body: unknown) => at(path(one), "owner", { method: "POST", body });
  const own = { accountId: accounts.owner, attemptId: attempt(1) };
  const first = saved(1);
  for (const [name, status, one, body] of [
    ["no body", 409, first, ""],
    ["no JSON", 409, first, "{"],
    ["null", 409, first, "null"],
    ["a list", 409, first, "[]"],
    ["a text", 409, first, JSON.stringify(accounts.owner)],
    ["another account", 409, first, { ...own, accountId: accounts.stranger }],
    ["a list with the account", 409, first, { ...own, accountId: [accounts.owner] }],
    ["another account and no id", 409, first, { accountId: accounts.stranger }],
    ["no id", 400, first, { accountId: accounts.owner }],
    ["a number for an id", 400, first, { ...own, attemptId: 5 }],
    ["an id in capitals", 400, first, { ...own, attemptId: attempt(1).toUpperCase() }],
    ["an id of another version", 400, first, { ...own, attemptId: attempt(1).replace("-4a5e-", "-7a5e-") }],
    ["an id with a space", 400, first, { ...own, attemptId: ` ${attempt(1)}` }],
    ["no id and no method", 400, "%20", { accountId: accounts.owner }],
    ["no method", 400, "%20%C2%A0%20", own],
    ["a method nobody has", 404, saved(999), own],
    ["a method by an odd name", 404, "%F0%9F%90%89", own],
    ["another's method", 404, saved(9), own],
    ["a guest's method", 404, saved(10), own],
    ["a method that is removed", 404, saved(3), own],
  ] as const)
    await compare.same(`chosen with ${name}`, status, ask(one, body));
  // The native host leaves a path with a zero to the TypeScript API.
  await compare.same("chosen with a zero", 503, ask("sci%00", own), { relayed: true });
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** The same change again, at either host, and the same id for another change. */
export async function choices(bench: Bench) {
  const { compare, at } = bench;
  await align(bench);
  const count = async (name: string, more: number, during: () => Promise<unknown>) => {
    const before = await stored(bench);
    await during();
    const made = (await stored(bench)) - before;
    compare.note(name, made === more ? null : `stored ${made} events`);
  };
  const all = async (name: string, caller: CallerName = "owner") => {
    const { native } = await compare.same(`the methods after ${name}`, 200, at(methods, caller));
    return native.json<Readonly<{ items: readonly Told[] }>>().items.filter((one) => one.is_default);
  };
  const [first, second, unready, eighth] = [saved(1), saved(2), saved(4), saved(8)];

  await count("a method that is chosen", events, async () => {
    const told = await chosen(bench, "a method that is chosen", choose(bench, first, 1), first);
    expected(bench, "a method that is chosen", told, () => told.json<Told>().is_default, true);
    for (const door of ["front", "back"] as const)
      await chosen(bench, `it is chosen again, ${door}`, choose(bench, first, 1), first, door);
    // Spaces around it are not part of its name.
    await chosen(bench, "it is chosen between spaces", choose(bench, `%20${first}%20`, 1), first);
  });
  const own = (await all("a choice")).map((one) => one.instrument_id);
  compare.note("the one that is chosen", own.join() === first ? null : `is ${own.join()}`);

  await count("one that is chosen behind", events, async () => {
    await chosen(bench, "one that is chosen behind", choose(bench, second, 2), second, "back");
    await chosen(bench, "it is chosen again in front", choose(bench, second, 2), second);
    // The first is told as it is now.
    const told = await chosen(bench, "the one before it", choose(bench, first, 1), first);
    expected(bench, "the one before it", told, () => told.json<Told>().is_default, false);
  });
  await count("the same id for something else", 0, async () => {
    for (const door of ["front", "back"] as const) {
      await compare.same(`the same id for another method, ${door}`, 409, choose(bench, second, 1), { door });
      await compare.same(`the same id for an agent, ${door}`, 409, choose(bench, first, 1, "agent that sells"), {
        door,
      });
    }
  });
  await count("an agent's own", events, async () => {
    const agents = "agent that sells";
    await chosen(bench, "an agent's own", choose(bench, eighth, 3, agents), eighth);
    await chosen(bench, "an agent's own again", choose(bench, eighth, 3, agents), eighth, "back");
    await compare.same("the agent's id for its owner", 409, choose(bench, eighth, 3));
  });
  await count("the one that is chosen already", events, () =>
    chosen(bench, "the one that is chosen already", choose(bench, eighth, 4), eighth),
  );
  await count("one that is not set up", events, () =>
    chosen(bench, "one that is not set up", choose(bench, unready, 5), unready),
  );
  // An id is one account's.
  await count("another account's", events, () =>
    chosen(bench, "another account's", choose(bench, saved(9), 1, "stranger", accounts.stranger), saved(9)),
  );
  await all("every choice");
  await all("every choice", "stranger");
}

export const context = (tenantId: string, account: string) =>
  ({
    tenantId,
    audit: { performedByUserId: id("usr", 1), forAccountId: account },
  }) as unknown as EventStoreContext;

/** What an owner's change stores when it begins and when it is done. */
const history = (one: string, n: number) => {
  const actor = `account:${accounts.owner}`;
  const fingerprint = hash([1, "default", accounts.owner, actor, one, null, null]);
  const streamId = `${kind}-${hash([accounts.owner, attempt(n)])}`;
  const begun: Event = {
    eventType: started,
    payload: { version: 1, kind: "default", accountId: accounts.owner, instrumentId: one, fingerprint },
  };
  const auditId = `audit_default_${hash([streamId, fingerprint])}`;
  const done: Event = {
    eventType: completed,
    payload: { version: 1, kind: "default", instrumentId: one, auditId },
  };
  return { streamId, begun, done };
};
export async function tell(
  { databases }: Bench,
  streamId: string,
  all: readonly Event[],
  by: EventStoreContext = context("tnt_identity", accounts.owner),
) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "payments") }).appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: by,
      events: [...all],
    });
}

/** A change that was only begun, one whose method has gone since, and histories nobody writes. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  const both = async (name: string, status: number, one: string, n: number) => {
    for (const door of ["front", "back"] as const)
      await compare.same(`${name}, ${door}`, status, choose(bench, one, n), { door });
  };
  const first = saved(1);
  await align(bench);
  const begun = history(first, 20);
  await tell(bench, begun.streamId, [begun.begun]);
  await both("one that was only begun", 200, first, 20);
  const gone = history(saved(3), 21);
  await tell(bench, gone.streamId, [gone.begun]);
  await both("one that was begun for a method that is gone", 404, saved(3), 21);

  const { begun: start, done } = history(first, 0);
  const payload = (event: Event, change: Event["payload"]): Event => ({
    ...event,
    payload: { ...event.payload, ...change },
  });
  for (const [n, [name, status, make]] of (
    [
      ["only its end", 503, () => [done]],
      ["two ends", 503, (its) => [its.begun, its.done, its.done]],
      ["another end", 503, (its) => [its.begun, payload(its.done, { auditId: "audit_other" })]],
      ["an end that says more", 503, (its) => [its.begun, payload(its.done, { more: 1 })]],
      ["a beginning that says more", 503, (its) => [payload(its.begun, { more: 1 })]],
      ["a beginning of another version", 503, (its) => [payload(its.begun, { version: 2 })]],
      ["a beginning without a method", 503, (its) => [payload(its.begun, { instrumentId: "" })]],
      ["an event nobody knows", 503, (its) => [its.begun, { eventType: `${kind}.odd.v1`, payload: {} }]],
      ["another kind of change", 409, () => [payload(start, { kind: "remove", fingerprint: hash("other") })]],
      ["another kind of the same", 503, (its) => [payload(its.begun, { kind: "remove" })]],
      ["more than it can have", 503, (its) => [its.begun, ...Array.from({ length: 10 }, () => its.done)]],
    ] as readonly (readonly [string, number, (its: ReturnType<typeof history>) => Event[]])[]
  ).entries()) {
    const its = history(first, 30 + n);
    await tell(bench, its.streamId, make(its));
    await both(`a history with ${name}`, status, first, 30 + n);
  }
  for (const [n, by] of [context("tnt_other", accounts.owner), context("tnt_identity", accounts.stranger)].entries()) {
    const its = history(first, 50 + n);
    await tell(bench, its.streamId, [its.begun], by);
    await both(`a history of another ${n ? "account" : "tenant"}`, 503, first, 50 + n);
  }

  // A change that was made is told as the method is now, and not at all without the method.
  await put(bench, method(20, { display_label: "Gone soon" }));
  await both("one that will go", 200, saved(20), 22);
  await remove(bench, saved(20));
  await both("one that is removed since", 200, saved(20), 22);
  await compare.same("one that is removed, chosen anew", 404, choose(bench, saved(20), 23));
  await everywhere(bench, "DELETE FROM payments_saved_checkout_instruments WHERE instrument_id = $1", [saved(20)]);
  await both("one that is not there since", 503, saved(20), 22);
  await align(bench);
}

/** More methods than one event holds: what can be paid with is in each of the events. */
export async function manyMethods(bench: Bench) {
  const { compare, databases } = bench;
  await align(bench);
  for (let n = 0; n < 220; n += 1)
    await put(
      bench,
      method(1_000 + n, {
        account_id: accounts.stranger,
        display_label: `${n} ${"\u{1F409}".repeat(60)}`,
        readiness: n % 9 ? "removed" : "ready",
        removed_at: n % 9 ? ago(day) : null,
      }),
    );
  const before = await stored(bench);
  const one = saved(1_009);
  await chosen(bench, "one of very many", choose(bench, one, 60, "stranger", accounts.stranger), one);
  const told = (await stored(bench)) - before;
  compare.note("one of very many", told > events ? null : `stored ${told} events`);
  await compare.rows(
    "what is told of very many",
    (side: Side) => databases.on(side, "payments"),
    `SELECT payload::text AS row FROM event_store_events WHERE event_type = '${published}' ORDER BY global_position`,
  );
  // More that can be paid with than every event may repeat.
  await everywhere(
    bench,
    "UPDATE payments_saved_checkout_instruments SET readiness = 'ready', removed_at = NULL WHERE account_id = $1",
    [accounts.stranger],
  );
  await chosen(bench, "one of very many in use", choose(bench, one, 61, "stranger", accounts.stranger), one);
}

/** Somebody else changes the account's methods, and this change waits for it. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  const account = `payments:account:${accounts.owner}`;
  const lock = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [account]);
  const removing = async (client: PgPoolClient) => {
    await lock(client);
    await client.query(
      "UPDATE payments_saved_checkout_instruments SET readiness = 'removed' WHERE instrument_id = $1",
      [saved(5)],
    );
  };
  for (const [name, hold, one, n, status] of [
    ["that waits for a moment", lock, saved(1), 70, 200],
    ["of a method that goes meanwhile", removing, saved(5), 71, 404],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`a choice ${name}`, status, choose(bench, one, n));
        await held.waiting(bench, "payments");
        await release();
        await answer;
      },
      "payments",
    );
    await align(bench);
    await compare.same(`a choice ${name}, again`, status, choose(bench, one, n));
  }
}

/** The host dies while a change is stored, or the caller leaves, and the same request is sent again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  const [first, second] = [saved(1), saved(2)];
  const again = async (name: string, ask: Ask, one: string, more: number) => {
    const before = await stored(bench);
    await chosen(bench, name, ask, one);
    await chosen(bench, `${name}, behind`, ask, one, "back");
    const made = (await stored(bench)) - before;
    compare.note(name, made === more ? null : `stored ${made} events`);
  };
  const note = {
    table: "payments_saved_checkout_instrument_audit",
    on: "BEFORE INSERT ON payments_saved_checkout_instrument_audit",
    when: "true",
  };
  const all: readonly Death[] = [["the note of it", note, false], ...deaths(completed)];
  for (const [n, death] of all.entries()) {
    const one = n % 2 ? first : second;
    const ask = choose(bench, one, 80 + n);
    await dies(bench, death, ask, 503);
    // What is left of a change that was not stored is that it was begun.
    await again(`chosen after a death at ${death[0]}`, ask, one, death[2] ? 0 : events - 1);
  }
  const ask = choose(bench, first, 90);
  await leaves(bench, deaths(completed)[0][1], ask, events);
  await again("chosen after a caller left", ask, first, 0);
  await align(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const db = databases.on("native", "payments");
  const [first, second] = [saved(1), saved(2)];
  await crowd(
    bench,
    "one change asked for many times",
    [200],
    times(() => choose(bench, first, 100)),
    () => events,
  );
  await crowd(
    bench,
    "many changes at once",
    [200],
    times((n) => choose(bench, n % 2 ? first : second, 101 + n)),
    (done) => done * events,
  );
  const half = times((n) => choose(bench, n % 2 ? first : second, 120));
  // One id for two changes: only one of them is made.
  const before = await stored(bench);
  const answers = await Promise.all(
    half.map((ask, n) => compare.alone("one id", "native", ask, n % 4 < 2 ? "front" : "back")),
  );
  const statuses = answers.map(({ status }) => status);
  const made = (await stored(bench)) - before;
  const isOne = statuses.filter((status) => status === 200).length === crowded / 2;
  const others = statuses.every((status) => status === 200 || status === 409);
  compare.note("one id for two changes", isOne && others && made === events ? null : `${statuses} and ${made} events`);

  const { rows } = await db.query<{ is_default: string; told: string }>(
    `SELECT
        (SELECT string_agg(instrument_id, ',') FROM payments_saved_checkout_instruments
          WHERE account_id = $1 AND is_default) AS is_default,
        (SELECT string_agg(one ->> 'instrumentId', ',')
          FROM (SELECT payload FROM event_store_events WHERE event_type = $2 AND for_account_id = $1
            ORDER BY global_position DESC LIMIT 1) last,
            jsonb_array_elements(payload -> 'savedCheckoutInstruments') one
          WHERE one ->> 'isDefault' = 'true') AS told`,
    [accounts.owner, published],
  );
  const { is_default: own, told } = rows[0]!;
  compare.note(
    "what is chosen at last",
    (own === first || own === second) && own === told ? null : `${own} and ${told}`,
  );
  await gaps(bench);
}
