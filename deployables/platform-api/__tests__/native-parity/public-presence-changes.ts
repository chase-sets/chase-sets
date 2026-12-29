import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import type { CallerName } from "./callers";
import { readable, type Answer, type Ask } from "./compare";
import { parityConfig } from "./config";
import type { Side } from "./databases";
import { after, applied, type Subscribed } from "./freshness";
import { expected } from "./payments-reads";
import {
  address,
  checks,
  crowd,
  documents,
  host,
  noted,
  people,
  person,
  theirWords,
  type Row,
} from "./public-presence-fixtures";
import { elsewhere, network, operator, paths, standing } from "./public-presence-reads";
import { anew, everywhere, own, tables } from "./public-presence-stored";
import { told } from "./public-presence-writes";
import { ago, day } from "./times";

const mail = "public-presence-waitlist-transactional-email-projection";
/** What follows each source. */
const follows: Readonly<Record<string, readonly Subscribed[]>> = {
  [own]: [
    ["platform-policy-document-projection", 1],
    ["public-presence-waitlist-projection", 1],
    [mail, 1],
  ],
  identity: [[mail, 1]],
};

/** The list of signups waits for the projection of the signups alone, and all others for all of it. */
export async function readAfterWrite(bench: Bench) {
  const { databases, compare } = bench;
  const { rows } = await databases
    .on("native", own)
    .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events");
  // The last of its own events is the one nothing has applied at the end.
  const last = Number(rows[0]!.last);
  const everything: Readonly<Record<string, number>> = { identity: noted, [own]: last - 1 };
  const staff: readonly string[] = [paths.metrics, paths.campaign, paths.messages];
  const broad = [...staff, paths.count, paths.bar, standing(person(1))];
  const callerOf = (path: string): CallerName => (path === paths.list || staff.includes(path) ? operator : "nobody");
  type Sources = Readonly<Record<string, number>>;
  const step = async (when: string, sources: Sources, status: 200 | 503, those: readonly string[]) => {
    const asks = those.map((path) =>
      compare.same(`${path} ${when}`, status, elsewhere(after(bench, path, sources, callerOf(path)))),
    );
    await Promise.all(asks);
  };
  const each = [...broad, paths.list];
  // The answer names every projection that is behind, in one order.
  await step("before anything was applied", everything, 503, each);
  for (const [source, projections] of Object.entries(follows)) {
    const named = { [source]: everything[source]! };
    await step(`before ${source}`, named, 503, source === own ? each : broad);
    let listed = source !== own;
    if (listed) await step(`before ${source}`, named, 200, [paths.list]);
    for (const [index, one] of projections.entries()) {
      await applied(bench, own, source, everything[source]!, [one]);
      listed ||= one[0] === "public-presence-waitlist-projection";
      await step(`with ${one[0]} of ${source}`, named, index === projections.length - 1 ? 200 : 503, broad);
      await step(`with ${one[0]} of ${source}`, named, listed ? 200 : 503, [paths.list]);
    }
  }
  await step("when all is there", everything, 200, each);
  const newer = { [own]: last };
  await step("behind something newer", newer, 503, each);
  // It follows none of these.
  await step("beside others", { catalog: 99, settlement: 99, auth: 99_999 }, 200, each);
  // Who may not read is told so without waiting. The TypeScript API waits first.
  for (const [path, caller, status] of [
    [paths.list, "owner", 403],
    [paths.metrics, "owner", 403],
    [paths.messages, "nobody", 401],
  ] as const) {
    const [name, ask] = [`${path} by ${caller}, behind something newer`, after(bench, path, newer, caller)];
    const { status: first } = await compare.alone(name, "typescript", ask);
    // The newest is an event nothing handles, which a wait for handled events alone passes over.
    const waits = !parityConfig()!.handledEvents;
    compare.note(name, first === (waits ? 503 : status) ? null : `typescript answered ${first}`);
    await compare.alone(name, "native", ask, "front", status);
  }
}

const relay = { relayed: true };
/** Someone who is not there yet. */
const newcomer = "newcomer@example.test";

async function joins(bench: Bench) {
  const { compare, at } = bench;
  const post = (path: string, body: unknown) => at(path, "nobody", { method: "POST", body });
  const signup = {
    email: ` ${newcomer.toUpperCase()} `,
    role: "sell",
    interests: ["bulk-listing"],
    marketingConsent: true,
    referredBySignupId: host,
    games: ["pokemon"],
    inventorySize: "under_100",
    source: { pagePath: "/", referrer: "https://example.test/", utmSource: "source-1" },
  };
  // Each side mints a key of its own.
  const keyless = {
    told: ({ text }: Answer) => readable(text.replace(/"answersKey":"[\w-]{32}"/u, '"answersKey":"one"')),
  };
  const joined = await compare.same("someone signs up", 201, post("/waitlist", signup), { ...relay, ...keyless });
  const keyOf = (side: Side) => joined[side].json<{ answersKey: string }>().answersKey;
  if (joined.native.status !== 201) return;
  const digest = (side: Side) => createHash("sha256").update(keyOf(side)).digest("hex");
  compare.twins.pair(digest("typescript"), digest("native"));
  const one = joined.native.json<{ id: string }>().id;
  const place = async (when: string) =>
    (await compare.same(`their place ${when}`, 200, elsewhere(at(standing(one), "nobody")))).native;
  // It has an event, and no row until the projection has run.
  const waiting = await place("before it is known");
  expected(bench, "a place nobody knows yet", waiting, () => waiting.json(), {
    referralCount: 0,
    referralGoal: 3,
    queuePosition: null,
    totalSignups: people.length,
    positionsAdvanced: 0,
  });
  await bench.sync();
  const known = await place("when it is known");
  expected(bench, "how many there are", known, () => known.json<Row>().totalSignups, people.length + 1);
  const { native: brought } = await compare.same("who brought them", 200, elsewhere(at(standing(host), "nobody")));
  expected(bench, "who brought them", brought, () => brought.json<Row>().referralCount, 5);
  await compare.same("the same address again", 200, post("/waitlist", signup), relay);
  const quality = (side: Side) =>
    post(`/waitlist/${one}/cohort-quality`, { answersKey: keyOf(side), games: ["yu-gi-oh"], hasStoreLink: true });
  await compare.same("what they sell", 200, quality);
  await bench.sync();
  for (const path of [`${paths.list}?search=${newcomer}`, paths.list, paths.metrics, paths.campaign])
    await compare.same(`${path} afterwards`, 200, at(path, operator));
}

async function announces(bench: Bench) {
  const { compare, at } = bench;
  const body = {
    title: theirWords,
    tone: "success",
    displayOrder: -9,
    startsAt: "2026-01-01T00:00:00+02:00",
    endsAt: "2099-01-01T00:00:00Z",
  };
  const create = at(paths.messages, operator, { method: "POST", body });
  const made = await compare.same("one more message", 201, create, told);
  const mine = (side: Side) => `${paths.messages}/${made[side].json<{ id: string }>().id}`;
  const read = async (when: string, shows: boolean) => {
    for (const [path, caller, there] of [
      [paths.messages, operator, true],
      [paths.bar, "nobody", shows],
    ] as const) {
      const { native } = await compare.same(`${path} ${when}`, 200, at(path, caller), told);
      const isFirst = () => native.json<{ items: readonly Row[] }>().items[0]!.title === theirWords;
      expected(bench, `${path} ${when}`, native, isFirst, there);
    }
  };
  const say = (name: string, path: (side: Side) => string, method: string, more?: unknown) =>
    compare.same(name, 200, (side) => at(path(side), operator, { method, body: more }), told);
  await read("with one more", true);
  await say("a message is taken down", (side) => `${mine(side)}/deactivate`, "POST", {});
  await read("with one taken down", false);
  await say("a message is changed", mine, "PUT", { ...body, endsAt: null, linkLabel: "More" });
  await read("with one changed", true);
  await say("a message is taken away", mine, "DELETE");
  const { native } = await compare.same("the messages at the end", 200, at(paths.messages, operator));
  expected(bench, "the messages at the end", native, () => native.text.includes("More"), false);
}

/** What visitors and operators write is read at either host. */
export async function written(bench: Bench) {
  await joins(bench);
  await announces(bench);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const post = (path: string, caller: CallerName, body: unknown = {}) => at(path, caller, { method: "POST", body });
  for (const [name, status, ask] of [
    ["a file of the signups", 200, at("/admin/waitlist/export", operator)],
    ["a file of some of them", 200, at("/admin/waitlist/export?role=buy&sort=referrals", operator)],
    ["a file, by a seller", 403, at("/admin/waitlist/export", "owner")],
    ["a file, by nobody", 401, at("/admin/waitlist/export", "nobody")],
    ["a signup that is none", 400, post("/waitlist", "nobody")],
    ["a signup of a machine", 400, post("/waitlist", "nobody", { website: "a" })],
    ["a link for a creator, by a seller", 403, post("/admin/waitlist/referral-link/provision", "owner")],
    ["a change nobody can make", 404, post(`${paths.messages}/pbm_first/show`, operator)],
    ["one message", 404, at(`${paths.messages}/pbm_first`, operator)],
    ["a list with a slash at its end", 404, at(`${paths.list}/`, operator)],
    ["the waitlist, for a visitor", 404, at("/waitlist", "nobody")],
    ["one signup", 404, at(`/waitlist/${person(1)}`, "nobody")],
    ["a method the count does not have", 404, at(paths.count, "nobody", { method: "DELETE" })],
    ["a path nobody knows", 404, at("/nothing", operator)],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  const message = `${paths.messages}/{messageId}`;
  await bench.restart({
    PLATFORM_API_NATIVE_EXCEPT: `GET /api/${own}${paths.list},PUT /api/${own}${message}`,
  });
  const change = (method: string) => at(`${paths.messages}/pbm_nobody`, operator, { method, body: { title: "a" } });
  await compare.same("handed back", 200, at(paths.list, operator), relay);
  await compare.same("a change handed back", 404, change("PUT"), relay);
  await compare.same("a change not handed back", 404, change("DELETE"));
  await compare.same("not handed back", 200, at(paths.metrics, operator));
  await bench.restart();
}

/** The first wave has whom it needs, and there are more signups than a page holds. */
export async function enough(bench: Bench) {
  const { compare, at } = bench;
  const howMany = async (when: string) => {
    const { native } = await compare.same(`how many ${when}`, 200, at(paths.count, "nobody"));
    return Number(native.json<Row>().displayCount);
  };
  await anew(bench);
  const before = await howMany("there are");
  const many = 525;
  await everywhere(
    bench,
    `INSERT INTO ${tables.signups} (signup_id, email, role, interests, email_consent_accepted_at, page_path,
        utm_source, games, inventory_size, submitted_at, updated_at)
      SELECT 'wls_many' || n, 'many-' || n || '@example.test', CASE n % 4 WHEN 0 THEN 'both' ELSE 'buy' END, '[]',
        $1::timestamptz, '/', 'source-' || n % 40,
        CASE n % 4 WHEN 0 THEN
          '["pokemon", "magic-the-gathering", "yu-gi-oh", "disney-lorcana", "one-piece-card-game"]'::jsonb
        ELSE '[]' END,
        '2000_plus', $1::timestamptz + n * interval '1 second', $1::timestamptz + n * interval '1 second'
      FROM generate_series(1, ${many}) AS n`,
    [ago(day)],
  );
  const { native } = await compare.same("a campaign that brought many", 200, at(paths.campaign, operator));
  const met = () => {
    const { admissionBar: bar } = native.json<Readonly<{ admissionBar: Row }>>();
    return [bar.totalSignupsMet, bar.qualifiedSellersMet, bar.allGamesCovered, bar.admitted];
  };
  expected(bench, "a campaign that brought many", native, met, [true, true, true, true]);
  const { native: page } = await compare.same("a full page", 200, at(`${paths.list}?limit=1000`, operator));
  expected(bench, "a full page", page, () => page.json<Row>().count, 500);
  await compare.same("the page after it", 200, at(`${paths.list}?limit=500&offset=500`, operator));
  await compare.same("their number", 200, at(paths.metrics, operator));
  await compare.same("the last of them", 200, elsewhere(at(standing(`wls_many${many}`), "nobody")));

  // A host tells how many there are as it counted them first, for a minute.
  const kept = await howMany("there were");
  await anew(bench);
  const now = await howMany("there are now");
  const told = JSON.stringify([kept - before, now - before]);
  compare.note("how many there are", told === JSON.stringify([0, many]) ? null : `is ${told}`);
}

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  const on = (side: Side) => databases.on(side, own);
  for (const [table, key, only] of [
    [tables.signups, "signup_id", "TRUE"],
    [tables.messages, "id", "TRUE"],
    [tables.documents, "document_id", "TRUE"],
    // The code by which a new signup brings others is made of chance.
    ["event_store_events", "global_position", "event_type NOT LIKE '%.waitlist-referral-code.%'"],
  ] as const) {
    const row = "(to_jsonb(row) - 'public_referral_code')::text AS row";
    const rows = await compare.rows(table, on, `SELECT ${row} FROM ${table} row WHERE ${only} ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  const unspoken = [
    network,
    person(1),
    address(10),
    crowd,
    newcomer,
    checks[0],
    "shouting",
    "the-key-of-",
    documents.usual,
  ];
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/${own}${paths.metrics}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unspoken])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Before anyone signed up or said anything. */
export async function empty(bench: Bench) {
  const { compare, at } = bench;
  await everywhere(bench, `TRUNCATE ${Object.values(tables).join(", ")}`);
  await anew(bench);
  const { native } = await compare.same("nobody at all", 200, at(paths.count, "nobody"));
  expected(bench, "nobody at all", native, () => native.json(), { displayCount: null });
  await compare.same("no messages", 200, at(paths.bar, "nobody"));
  await compare.same("no place in no line", 404, elsewhere(at(standing("wls_nobody"), "nobody")));
  for (const path of [paths.list, `${paths.list}?sort=referrals`, paths.metrics, paths.campaign, paths.messages])
    await compare.same(`${path} of nothing`, 200, at(path, operator));
}
