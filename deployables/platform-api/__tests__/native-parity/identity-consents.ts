import { randomUUID } from "node:crypto";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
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
import { managingAgent, platformAgent, tell } from "./identity-fixtures";
import { agreed } from "./identity-reads";

const withdrawn = "identity.consent.withdrawn";
const projection = "identity-consent-projection";
/** The one that says which consent counts for an account. */
const shared = "identity-consent-current-state-projection";
const checkpoint = `${projection}:identity:v1`;

const forbidden = refusedFor("authorization_forbidden");
const interrupted = refusedFor("interruption-safe-client-required");
const superseded = conflict("current-consent");
const overtaken = conflict("owner-version-conflict");

/** Consents with a stream, beside those of the fixture. The caller is the owner where nothing else is said. */
const consent = {
  first: id("cns", 50),
  second: id("cns", 51),
  "for the account": id("cns", 52),
  "in another account": id("cns", 53),
  "in no account": id("cns", 54),
  "a colleague's": id("cns", 55),
  "a colleague's for the account": id("cns", 56),
  "a viewer's for the account": id("cns", 57),
  "for the platform": id("cns", 58),
  "a guest's": id("cns", 59),
  nobody: id("cns", 99),
} as const;

type Given = Readonly<{
  sort?: "user" | "account";
  user?: string;
  account?: string | null;
  policy: string;
  version?: string;
  at?: string;
}>;

/** Records one on both sides, as registration does. */
export async function recorded({ databases }: Bench, one: string, given: Given) {
  const {
    sort = "user",
    user = id("usr", 1),
    account = accounts.owner,
    policy,
    version = "1",
    at = "2026-12-20T00:00:00.000Z",
  } = given;
  const payload = {
    consentId: one,
    subjectType: sort,
    userId: user,
    accountId: account,
    policyKey: policy,
    policyVersion: version,
    recordedAt: at,
  };
  for (const side of sides) await tell(databases.on(side, "identity"), "consent", one, [["recorded", payload]]);
}

const withdraw = (
  { at }: Bench,
  key: string | null,
  one: string,
  caller: CallerName = "owner",
  body: unknown = undefined,
) =>
  at(`${agreed}/${one}/withdraw`, caller, {
    method: "POST",
    body,
    ...(key === null ? {} : { headers: { "Idempotency-Key": key } }),
  });
const withdrawing = (one: string) => `action=withdraw&target=${one}`;

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "identity").query(sql, [...values]);
};

/** Notes when what a change is about is not told at this version. */
export const is = ({ compare }: Bench, name: string, told: Partial<Told>, version: number, status: string) => {
  const found = told.current as Readonly<{ version: number; status: string }> | undefined;
  compare.note(name, found?.version === version && found.status === status ? null : JSON.stringify(found));
};

/** Asks `unsure` in each state in which a projection of all that is stored cannot be believed all the same. */
export async function doubted(bench: Bench, projection: string, unsure: (name: string) => Promise<unknown>) {
  for (const [name, breaks, mends] of [
    [
      "while the projection is made anew",
      "UPDATE event_projection_group_generations SET rebuilding_generation = 2 WHERE projection_name = $1",
      "UPDATE event_projection_group_generations SET rebuilding_generation = NULL WHERE projection_name = $1",
    ],
    [
      "in another revision of the projection",
      "UPDATE event_projection_group_revisions SET projection_revision = 2 WHERE projection_name = $1",
      "UPDATE event_projection_group_revisions SET projection_revision = 1 WHERE projection_name = $1",
    ],
    [
      "while a stream is blocked",
      `INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
          first_blocked_stream_version, last_seen_global_position, state, updated_at)
        VALUES ($1 || ':identity:v1', 'identity.consent-x', 1, 1, 1, 'blocked', now())`,
      "DELETE FROM event_projection_blocked_streams WHERE projection_key = $1 || ':identity:v1'",
    ],
    [
      "while an event was refused",
      `INSERT INTO event_projection_poison_events (projection_key, event_id, projection_name, projection_kind, stream_id,
          stream_version, event_type, global_position, failure_kind, error_message, state, first_seen_at, last_seen_at)
        VALUES ($1 || ':identity:v1', 'evt_x', $1, 'subscription', 'identity.consent-x', 1, 'x', 1, 'poison', 'x',
          'ignored', now(), now())`,
      "DELETE FROM event_projection_poison_events WHERE projection_key = $1 || ':identity:v1'",
    ],
    [
      "while an event is applied",
      `INSERT INTO event_subscription_applications (projection_key, event_id, stream_id, stream_version, global_position,
          event_type, status, started_at, updated_at)
        VALUES ($1 || ':identity:v1', 'evt_x', 'identity.consent-x', 1, 1, 'x', 'started', now(), now())`,
      "DELETE FROM event_subscription_applications WHERE projection_key = $1 || ':identity:v1' AND event_id = 'evt_x'",
    ],
    [
      "after its database was recovered",
      "DELETE FROM event_projection_recovery_markers WHERE projection_key = $1 || ':identity:v1'",
      `INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
        SELECT 'subscription', checkpoint_key, last_global_position, now() FROM event_subscription_checkpoints
        WHERE checkpoint_key = $1 || ':identity:v1'`,
    ],
  ] as const) {
    await everywhere(bench, breaks, [projection]);
    await unsure(name);
    await everywhere(bench, mends, [projection]);
  }
}

/** A consent is taken back only once the projection that says which one counts can be believed. */
export async function believed(bench: Bench) {
  await recorded(bench, consent.first, { policy: "news-by-mail" });
  await recorded(bench, consent.second, { policy: "news-by-mail", version: "2" });
  await recorded(bench, consent["for the account"], { policy: "shop-terms", sort: "account" });
  await recorded(bench, consent["in another account"], { policy: "elsewhere", account: accounts.stranger });
  await recorded(bench, consent["in no account"], { policy: "before-accounts", account: null });
  await recorded(bench, consent["a colleague's"], { policy: "news-by-mail", user: id("usr", 7) });
  const colleague = { policy: "colleague-terms", sort: "account", user: id("usr", 12) } as const;
  await recorded(bench, consent["a colleague's for the account"], colleague);
  const viewer = { policy: "viewer-terms", sort: "account", user: id("usr", 2) } as const;
  await recorded(bench, consent["a viewer's for the account"], viewer);
  const platform = { policy: "house-terms", sort: "account", user: id("usr", 9), account: accounts.platform } as const;
  await recorded(bench, consent["for the platform"], platform);
  await recorded(bench, consent["a guest's"], { policy: "guest-terms", user: "usr_guest_checkout", account: null });

  const before = await events(bench);
  const ask = withdraw(bench, keyOf("c-none"), consent.second);
  const unsure = (name: string) => same(bench, `a consent, ${name}`, 503, ask, unknown);
  await unsure("before it is applied");
  await bench.sync();
  await everywhere(bench, "DELETE FROM event_projection_group_generations WHERE projection_name = $1", [projection]);
  await unsure("before the projection was first run");
  await bench.firstRun();
  await doubted(bench, projection, unsure);
  const ours = withdraw(bench, keyOf("c-none"), consent["for the account"]);
  await doubted(bench, shared, (name) => same(bench, `the account's consent, ${name}`, 503, ours, unknown));
  const after = await events(bench);
  bench.compare.note("consents nobody can be sure of", after === before ? null : `stored ${after - before}`);
}

export async function taken(bench: Bench) {
  const { compare, at, fixture } = bench;
  const none = keyOf("c-none");
  const before = await events(bench);
  const managesIt = refusal(fixture.callers["member without an email"], ["accounts.manage", "security.manage"]);
  const views = refusal(fixture.callers.viewer, ["accounts.manage", "security.manage"]);
  compare.note("the two colleagues", managesIt === null && views === 403 ? null : `are ${managesIt} and ${views}`);
  for (const [name, status, ask, expected] of [
    ["an empty key", 400, withdraw(bench, "", consent.second), interrupted],
    ["a key of another kind", 400, withdraw(bench, id("att", 1), id("usr", 1)), interrupted],
    ["an empty key, by nobody", 401, withdraw(bench, "", consent.second, "nobody"), {}],
    ["a key, by nobody", 401, withdraw(bench, none, id("usr", 1), "nobody"), {}],
    ["the id of a user", 400, withdraw(bench, none, id("usr", 1)), invalid],
    ["an id with a space before it", 400, withdraw(bench, none, `%20${consent.second}`), invalid],
    ["an id that is too long", 400, withdraw(bench, none, `cns_${"1".repeat(97)}`), invalid],
    ["one nobody gave", 503, withdraw(bench, none, consent.nobody), unknown],
    ["one without a stream", 503, withdraw(bench, none, id("cns", 2)), unknown],
    ["one that counts no more", 409, withdraw(bench, none, consent.first), superseded],
    ["one that was given in another account", 403, withdraw(bench, none, consent["in another account"]), forbidden],
    ["one from before there were accounts", 403, withdraw(bench, none, consent["in no account"]), forbidden],
    ["a colleague's", 403, withdraw(bench, none, consent["a colleague's"]), forbidden],
    ["a colleague's for the account", 403, withdraw(bench, none, consent["a colleague's for the account"]), forbidden],
    ["one by a stranger", 403, withdraw(bench, none, consent.second, "stranger"), forbidden],
    ["one by an administrator", 403, withdraw(bench, none, consent.second, "platform admin"), forbidden],
    ["a viewer's", 403, withdraw(bench, none, consent["a viewer's for the account"], "viewer"), forbidden],
    [
      "the account's, by an agent that views",
      403,
      withdraw(bench, none, consent["for the account"], "agent"),
      forbidden,
    ],
    [
      "the platform's, by an administrator's agent that may not",
      403,
      withdraw(bench, none, consent["for the platform"], "platform admin's agent of the catalog only"),
      forbidden,
    ],
    ["a guest's", 403, withdraw(bench, none, consent["a guest's"], "checkout guest"), forbidden],
  ] as const)
    await same(bench, `taking back ${name}`, status, ask, expected);
  for (const query of [withdrawing(consent.second), withdrawing(consent.nobody), withdrawing(id("usr", 1))])
    await same(bench, `what came of nothing: ${query}`, 200, look(bench, none, query), nothing);
  const after = await events(bench);
  compare.note("consents that are kept", after === before ? null : `stored ${after - before}`);

  const [first, again] = [keyOf("c-1st"), keyOf("c-2nd")];
  const unread = withdraw(bench, first, consent.second, "owner", "{");
  is(bench, "taken back", await same(bench, "taken back", 200, unread, isNew), 2, "withdrawn");
  for (const door of ["front", "back"] as const) {
    await same(bench, `taken back, again, ${door}`, 200, withdraw(bench, first, consent.second), isOld, door);
    const other = withdraw(bench, first, consent["in no account"]);
    await same(bench, `the same key for another, ${door}`, 403, other, forbidden, door);
    const query = withdrawing(consent.second);
    await same(bench, `what came of it, ${door}`, 200, look(bench, first, query), isOld, door);
    await same(bench, `what came of it, to an agent, ${door}`, 200, look(bench, first, query, "agent"), isOld, door);
    const asked = look(bench, first, query, "stranger");
    await same(bench, `what came of it, to a stranger, ${door}`, 200, asked, nothing, door);
  }
  // What was stored last is not applied, so nobody knows whether it is still the one that counts.
  const twice = withdraw(bench, again, consent.second);
  await same(bench, "taken back twice at once", 503, twice, unknown);
  await bench.sync();
  const stored = await events(bench);
  is(bench, "taken back twice", await same(bench, "taken back twice", 200, twice, isNew), 2, "withdrawn");
  compare.note("taken back twice", (await events(bench)) === stored + 1 ? null : "is more than a receipt");
  await same(bench, "taken back twice, again", 200, twice, isOld, "back");
  await same(bench, "one that counted before", 409, withdraw(bench, none, consent.first), superseded);

  const shop = consent["for the account"];
  const theirs = keyOf("c-shop");
  await same(bench, "the account's", 200, withdraw(bench, theirs, shop, managingAgent as CallerName), isNew, "back");
  await same(bench, "the account's, again", 200, withdraw(bench, theirs, shop), isOld);
  await same(bench, "what came of the account's", 200, look(bench, theirs, withdrawing(shop)), isOld);
  // An agent that may not manage the account is told of nothing.
  const asked = look(bench, theirs, withdrawing(shop), "agent");
  await same(bench, "what came of the account's, to an agent that views", 200, asked, nothing);
  for (const [name, one, caller] of [
    ["a colleague's for the account", consent["a colleague's for the account"], "member without an email"],
    ["the platform's", consent["for the platform"], "platform admin"],
  ] as const) {
    await bench.sync();
    const key = keyOf(`c-${one.slice(-3)}`);
    await same(bench, name, 200, withdraw(bench, key, one, caller), isNew);
    await same(bench, `${name}, again`, 200, withdraw(bench, key, one, caller), isOld, "back");
  }
  const byAgent = look(bench, keyOf("c-058"), withdrawing(consent["for the platform"]), platformAgent as CallerName);
  await same(bench, "what came of the platform's, to an administrator's agent", 200, byAgent, isOld);

  await bench.sync();
  for (const caller of ["owner", "manager", "platform admin"] as const)
    await compare.same(`the consents of the ${caller} after all`, 200, at(agreed, caller));
  await compare.same("taken back without a key", 200, withdraw(bench, null, consent.second));
  await compare.same("taken back without a key, by nobody", 401, withdraw(bench, null, consent.second, "nobody"));
}

export async function givers(bench: Bench) {
  for (const [n, [name, caller]] of Object.entries(bench.fixture.callers).entries()) {
    const who = name as CallerName;
    const key = keyOf(`c-w${n}`);
    const isKnown = caller.may !== null;
    await same(bench, `an empty key by ${name}`, isKnown ? 400 : 401, withdraw(bench, "", consent.nobody, who), {
      ...(isKnown ? interrupted : {}),
    });
    const nobody = caller.may === null ? 401 : 503;
    await same(bench, `one nobody gave, by ${name}`, nobody, withdraw(bench, key, consent.nobody, who));
    const mine = ["owner", "owner by bearer", "owner beside cookies nobody can decode", managingAgent];
    // Any agent of theirs may take back what they agreed to for themselves.
    const theirs = [...mine, "agent", "agent of payouts only", "agent of the catalog only", "agent that sells"];
    const status = caller.may === null ? 401 : theirs.includes(name) ? 200 : 403;
    await same(bench, `one taken back by ${name}`, status, withdraw(bench, key, consent.second, who), {
      ...(status === 200 ? isNew : {}),
    });
    const asked = look(bench, key, withdrawing(consent.second), who);
    await same(bench, `what came of it, to ${name}`, caller.may === null ? 401 : 200, asked, {
      ...(status === 200 ? isOld : status === 401 ? {} : nothing),
    });
  }
}

export async function spoiled(bench: Bench) {
  const [one, key] = [id("cns", 60), keyOf("c-brk")];
  await recorded(bench, one, { policy: "spoiled" });
  await bench.sync();
  const ask = withdraw(bench, key, one);
  await same(bench, "a consent before the damage", 200, ask, isNew);
  const both = async (name: string, expected: Partial<Told>, status: number) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `a consent with ${name}, ${door}`, status, ask, expected, door);
      const asked = look(bench, key, withdrawing(one));
      await same(bench, `what came of it with ${name}, ${door}`, 200, asked, expected, door);
    }
  };
  for (const [name, what, column, value] of [
    ["a receipt of no event", "receipt", "payload", "jsonb_set(payload, '{events}', '[]')"],
    ["a receipt of another", "receipt", "payload", `jsonb_set(payload, '{result,id}', '"${consent.first}"')`],
    ["another time", "name", "payload", 'payload || \'{"withdrawnAt": "2026-12-20T00:00:00.000Z"}\''],
    ["another version", "name", "payload", 'payload || \'{"policyVersion": "2"}\''],
    ["another user", "name", "payload", `payload || '{"userId": "${id("usr", 7)}"}'`],
    ["more to say", "name", "payload", 'payload || \'{"why": "x"}\''],
    ["an event nobody knows", "name", "event_type", "'identity.consent.renamed'"],
    ["a second beginning", "name", "event_type", "'identity.consent.recorded'"],
  ] as const)
    await broken(bench, what, column, value, () => both(name, unknown, 503));
  await both("nothing broken", isOld, 200);
}

export async function kept(bench: Bench) {
  const one = id("cns", 61);
  await recorded(bench, one, { policy: "kept" });
  await bench.sync();
  const ask = withdraw(bench, keyOf("c-held"), one);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [`identity.consent-${one}`]);
  await blocking(bench, row, () => same(bench, "a consent that is held for long", 409, ask, overtaken));
  await align(bench);
  const scope = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))", [
      JSON.stringify(["identity", "tnt_identity", "consent", "user", id("usr", 1), "kept"]),
    ]);
  const generation = (client: PgPoolClient) =>
    client.query("SELECT FROM event_projection_group_generations WHERE projection_name = $1 FOR UPDATE", [projection]);
  /** What an append holds until it is committed. */
  const append = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock_shared(-8041932795057830931::bigint)");
  for (const [name, hold] of [
    ["the policy is locked", scope],
    ["the projection is replaced", generation],
    ["another append goes on", append],
  ] as const)
    await blocking(bench, hold, () => same(bench, `a consent while ${name} for long`, 503, ask, unknown));
  await same(
    bench,
    "what came of a consent that was held",
    200,
    look(bench, keyOf("c-held"), withdrawing(one)),
    nothing,
  );
  await blocking(bench, scope, async (release) => {
    const asked = same(bench, "a consent while the policy is locked for a moment", 200, ask, isNew);
    await waiting(bench);
    await release();
    await asked;
  });
}

export async function fell(bench: Bench) {
  for (const [n, [word, write, isStored]] of [
    ["c-x1", inserted(receipt), false],
    ["c-x2", inserted(withdrawn), false],
    ["c-x3", committing(withdrawn), true],
  ].entries() as Iterable<[number, [string, ReturnType<typeof inserted>, boolean]]>) {
    const one = id("cns", 62 + n);
    await recorded(bench, one, { policy: `fell-${n}` });
    await bench.sync();
    const key = keyOf(word);
    await struck(bench, word, write, isStored, { key, ask: withdraw(bench, key, one), query: withdrawing(one) });
  }
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowd(bench: Bench) {
  const { compare, databases } = bench;
  const [one, other] = [id("cns", 65), id("cns", 66)];
  await recorded(bench, one, { policy: "crowd" });
  await recorded(bench, other, { policy: "crowd-of-one" });
  await bench.sync();
  const key = randomUUID();
  for (const [name, asked, asks] of [
    ["many take back one", one, Array.from({ length: crowded }, () => withdraw(bench, randomUUID(), one))],
    ["one takes it back many times", other, Array.from({ length: crowded }, () => withdraw(bench, key, other))],
  ] as const satisfies readonly (readonly [string, string, readonly Ask[]])[]) {
    const answers = await atOnce(bench, name, [200, 409, 503], asks);
    const made = answers.filter(({ status, json }) => status === 200 && json<Told>().newlyCommitted === true).length;
    compare.note(name, made > 0 ? null : "nobody was first");
    await bench.sync();
    for (const ask of asks) await compare.alone(`${name}, after all`, "native", ask, "front", 200);
    const { rows } = await databases.on("native", "identity").query<{
      count: string;
    }>("SELECT count(*) FROM event_store_events WHERE stream_id = $1 AND event_type = 'identity.consent.withdrawn'", [`identity.consent-${asked}`]);
    compare.note(name, rows[0]!.count === "1" ? null : `stored ${rows[0]!.count}`);
  }
  const { rows } = await databases.on("native", "identity").query<{
    state: string;
  }>("SELECT state FROM event_projection_blocked_streams WHERE projection_key = $1", [checkpoint]);
  compare.note("the projection", rows.length === 0 ? null : `has ${rows.length} streams that are blocked`);
}
