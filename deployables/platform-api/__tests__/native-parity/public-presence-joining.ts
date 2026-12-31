import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { trap, until, type Caught } from "./collections-failures";
import { readable, type Answer, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, waiting } from "./identity-attempts";
import { host, type Row } from "./public-presence-fixtures";
import { elsewhere, operator, paths } from "./public-presence-reads";
import {
  atCommit,
  crowded,
  dies,
  early,
  inserted,
  signed,
  stored,
  streamOf,
  streamOfAddress,
  tell,
  visitor,
  written,
} from "./public-presence-signups";
import { everywhere, own, tables } from "./public-presence-stored";
import { ago, minute } from "./times";

const path = "/waitlist";
type Joined = Readonly<{ id: string; version: number; answersKey?: string }>;

/** `stableWaitlistSignupId`, by which a test knows what will be stored. */
const usual = (email: string) =>
  `wls_${[...email].reduce((hash, one) => (hash * 33 + one.charCodeAt(0)) % 2 ** 32, 5_381).toString(36)}`;
/** Everyone who joins here has an address that begins alike. */
const named = (name: string) => `joins-${name}`;
const mail = (name: string) => `${named(name)}@example.test`;

const usually = { role: "sell", interests: ["bulk-listing"], marketingConsent: true, games: ["pokemon"] };
/** Each request comes from an address of its own. */
const join = ({ at }: Bench, body: unknown) => elsewhere(at(path, "nobody", { method: "POST", body }));
const joins = (bench: Bench, name: string, change: Row = {}) =>
  join(bench, { email: mail(name), ...usually, ...change });

/** Each side makes a key by chance, and an id where another address has the usual one. */
const minted = {
  told: ({ text }: Answer) =>
    readable(
      text
        .replace(/"answersKey":"[\w-]{32}"/u, '"answersKey":"one"')
        .replace(/"id":"wls_[0-9a-z]{25}"/u, '"id":"wls_one"'),
    ),
};

/** The digests of the two keys an address was answered with are of the same thing. */
async function paired({ compare, databases }: Bench, name: string) {
  const digestOn = async (side: Side) => {
    const { rows } = await databases.on(side, own).query<{
      digest: string;
    }>("SELECT payload->>'answersKeyDigest' AS digest FROM event_store_events WHERE stream_id = $1", [streamOfAddress(named(name))]);
    compare.note(`the keys of ${name}`, rows.length === 1 ? null : `${side} keeps ${rows.length}`);
    return rows[0]?.digest ?? "";
  };
  const native = await digestOn("native");
  compare.twins.pair(await digestOn("typescript"), native);
  return native;
}

async function joined(bench: Bench, name: string, change: Row = {}, door: Door = "front") {
  const { compare } = bench;
  const before = await stored(bench);
  const answers = await compare.same(`${name} joins`, 201, joins(bench, name, change), { door, ...minted });
  const now = (await stored(bench)) - before;
  compare.note(`${name} joins`, now === 4 ? null : `stored ${now}`);
  const digest = await paired(bench, name);
  const { answersKey = "", version } = answers.native.json<Joined>();
  const isKept = createHash("sha256").update(answersKey).digest("hex") === digest;
  compare.note(`the key of ${name}`, isKept ? null : "is not the one that is kept");
  compare.note(`the version of ${name}`, version === 2 ? null : `is ${version}`);
  return (side: Side) => answers[side].json<Joined>();
}

/** Somebody who joined before joins again, and one more event may say that they want no news. */
async function again(bench: Bench, name: string, change: Row, version: number, more: 0 | 1, door: Door = "front") {
  const { compare } = bench;
  const title = `${name} joins again, ${JSON.stringify(change)}, ${door}`;
  const before = await stored(bench);
  const { native } = await compare.same(title, 200, joins(bench, name, change), { door, ...minted });
  const is = native.status === 200 ? native.json<Joined>().version : null;
  const now = (await stored(bench)) - before;
  compare.note(title, is === version && now === more ? null : `is at ${is}, and stored ${now}`);
}

const source = {
  referrer: "\ta ",
  utmSource: "",
  utmMedium: 1,
  utmCampaign: "spring",
  utmContent: null,
  utmTerm: "é🐉",
};
const shop = { hasStoreLink: true, storeUrl: "https://shop.example.test/a" };
/** What somebody may say as they join, and whether that is to want news. */
const people: readonly (readonly [name: string, change: Row, wantsNews: boolean])[] = [
  ["with everything", { ...shop, inventorySize: "2000_plus", source }, true],
  ["with nothing more", { games: undefined, marketingConsent: undefined }, false],
  ["who buys", { ...shop, role: "buy", inventorySize: "under_100" }, true],
  ["in other forms", { role: ["both"], interests: [["set-completion"], "bulk-listing", "none", null, 1] }, true],
  ["with odd truths", { marketingConsent: "no", hasStoreLink: [], storeUrl: "\n HTTP://a.🐉b " }, true],
  ["with nothing true", { ...shop, marketingConsent: 0, hasStoreLink: "", inventorySize: "all" }, false],
  ["from a list", { source: [], games: "pokemon" }, true],
  ["from a page that is a number", { source: { pagePath: 1 } }, true],
  ["from a page of blanks", { source: { pagePath: " \ufeff" } }, true],
  ["brought by somebody", { referredBySignupId: ` ${host.toUpperCase()}\n` }, true],
  ["brought by nobody", { referredBySignupId: "wls-1" }, true],
  ["brought by a list", { referredBySignupId: [host] }, true],
];

export async function newcomers(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const [n, [title, change, wantsNews]] of people.entries()) {
    const name = title.replaceAll(" ", "-");
    const [first, second] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const told = await joined(bench, name, change, first);
    compare.note(`the id of ${name}`, told("native").id === usual(mail(name)) ? null : "is not the usual one");
    for (const door of [second, first])
      await again(bench, name, { ...change, marketingConsent: true, role: "none" }, 2, 0, door);
    // The key that either host gave is one to the other.
    const sells = (side: Side) =>
      elsewhere(
        at(`/waitlist/${told(side).id}/cohort-quality`, "nobody", {
          method: "POST",
          body: { answersKey: told(side).answersKey, inventorySize: "500_to_2000" },
        }),
      );
    await compare.same(`what ${name} sells`, 200, sells, { door: second });
    const [sold, off] = [change.role === "buy" ? 2 : 3, wantsNews ? 1 : 0] as const;
    await again(bench, name, { marketingConsent: false, role: "none" }, sold + off, off, second);
    // Nothing turns them on again.
    await again(bench, name, { marketingConsent: true }, sold + off, 0, first);
  }
  const me = "brought-by-themselves";
  await joined(bench, me, { referredBySignupId: usual(mail(me)) });
  await joined(bench, "in-capitals", { email: `\n ${mail("in-capitals").toUpperCase()} \ufeff` }, "back");
  await again(bench, "in-capitals", {}, 2, 0);

  // Each code is reserved under its digest.
  const { rows } = await databases.on("native", own).query<{ made: string; kept: string }>(
    `SELECT count(*)::text AS made, count(reserved.stream_id)::text AS kept
      FROM event_store_events recorded
      JOIN event_store_events issued ON issued.stream_id = recorded.stream_id
        AND issued.event_type = '${own}.waitlist-referral-code.issued'
        AND issued.payload->>'publicReferralCode' ~ '^wlr_[A-Za-z0-9_-]{32}$'
      LEFT JOIN event_store_events reserved ON reserved.event_type = '${own}.waitlist-referral-code.reserved'
        AND reserved.payload->>'codeDigest' = encode(sha256(convert_to(issued.payload->>'publicReferralCode', 'UTF8')), 'hex')
        AND reserved.stream_id = '${own}.waitlist-referral-code-' || (reserved.payload->>'codeDigest')
      WHERE recorded.event_type = '${own}.waitlist-signup.recorded' AND recorded.payload->>'email' LIKE 'joins-%'`,
  );
  const told = [rows[0]!.made, rows[0]!.kept].map(Number);
  compare.note("the codes", told.every((count) => count === people.length + 2) ? null : JSON.stringify(told));
  await bench.sync();
  await compare.same("everyone who joined", 200, at(`${paths.list}?search=joins-`, operator));
}

/** Whoever signed up before addresses were kept is found by the id of theirs, unless another has that one. */
export async function earlier(bench: Bench) {
  const { compare, at } = bench;
  const [mine, near] = ["was-here-a~", "was-here-b]"];
  const id = usual(mail(mine));
  compare.note("two addresses", id === usual(mail(near)) ? null : "have two ids");
  const news = { email: mail(mine), marketingConsentAcceptedAt: ago(minute), cohortQuality: null };
  await tell(bench, streamOf(id), [signed(id, news)]);
  await again(bench, mine, {}, 1, 0);
  await again(bench, mine, { marketingConsent: false }, 2, 1);
  await again(bench, mine, { marketingConsent: false }, 2, 0, "back");
  const told = await joined(bench, near);
  const isFresh = sides.every((side) => /^wls_[0-9a-z]{25}$/u.test(told(side).id));
  compare.note("an id of their own", isFresh ? null : "is the usual one");
  for (const door of ["back", "front"] as const) await again(bench, near, {}, 2, 0, door);
  await again(bench, mine, {}, 2, 0, "back");
  await bench.sync();
  await compare.same("who was here", 200, elsewhere(at(`/waitlist/${id}/referral-summary`, "nobody")));
  // Its id is made of chance, so no list may hold it.
  await everywhere(bench, `DELETE FROM ${tables.signups} WHERE email = $1`, [mail(near)]);

  // A history nobody writes.
  const odd = usual(mail("odd"));
  await tell(bench, streamOf(odd), [signed(odd, { email: mail("odd") }), ["signup.parked", {}]]);
  const before = await stored(bench);
  await compare.same("an odd history", 500, joins(bench, "odd"));
  compare.note("an odd history", (await stored(bench)) === before ? null : "is told more");
  await align(bench, own);
  await bench.sync();
  await everywhere(bench, `DELETE FROM ${tables.signups} WHERE signup_id = $1`, [odd]);
}

/** Whoever cannot join is told why, in one order, and nothing is stored. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["a list", "[]"],
    ["null", "null"],
    ["a text", '"a"'],
    ["no parts", {}],
    ["a machine", { email: mail("none"), ...usually, website: " a" }],
    ["a machine without an address", { website: "a", email: "none" }],
  ] as const)
    await compare.same(`joining with ${name}`, 400, join(bench, body));
  for (const [name, change] of [
    ["no address", { email: "none", role: "none" }],
    ["two addresses", { email: "a@b@c.d" }],
    ["an address with a blank", { email: "a b@c.d" }],
    ["an address that ends too soon", { email: "a@b." }],
    ["a role in other letters", { role: "Sell", interests: [] }],
    ["no role", { role: null }],
    ["no interest", { interests: [] }],
    ["an interest nobody has", { interests: ["none"] }],
    ["an interest that is a text", { interests: "bulk-listing" }],
  ] as const)
    await compare.same(`joining with ${name}`, 400, joins(bench, "none", change));
  // The TypeScript API fails at these: a value without a text, and a text the database does not hold.
  for (const [name, change] of [
    ["an address without a text", { email: { toString: 1 } }],
    ["a game without a text", { games: [{ toString: 1 }], role: "buy" }],
    ["a page without a text", { source: { pagePath: { toString: 1 } } }],
    ["a zero in the address", { email: "a\0@example.test" }],
    ["a zero in a shop", { hasStoreLink: true, storeUrl: "https://a.b\0c" }],
    ["a zero in a source", { source: { utmTerm: "a\0" } }],
  ] as const) {
    const ask = joins(bench, "none", change);
    await compare.alone(`joining with ${name}`, "typescript", ask, "front", 500);
    const told = await compare.alone(`joining with ${name}`, "native", ask, "front", 400);
    const { code } = told.json<{ error: Row }>().error;
    compare.note(`joining with ${name}`, code === "validation_failed" ? null : `is refused as ${String(code)}`);
  }
  await align(bench, own);
  compare.note("whoever could not join", (await stored(bench)) === before ? null : "was stored");
  // One address may not ask this often.
  const at: Bench["at"] = (...asked) => elsewhere(bench.at(...asked));
  await everyCaller({ ...bench, at }, "nothing", [["POST", path, 400]]);
}

/** How often one address may join, whoever it says it is, and what a policy makes of that. */
export async function limited(bench: Bench) {
  const { compare, at, databases } = bench;
  const from = (last: string, body: unknown = {}) =>
    at(path, "nobody", { method: "POST", body, headers: { "x-forwarded-for": `2001:db8:7a12::${last}` } });
  const often = async (last: string, most: number) => {
    for (let n = 1; n <= most; n += 1) await compare.same(`request ${n} of ${last}`, 400, from(last, n % 2 ? {} : "{"));
    for (const body of ["{", { email: mail("late"), ...usually }])
      await compare.same(`one request too many of ${last}`, 429, from(last, body));
  };
  await often("1", 20);
  await compare.same("a request of another address", 400, from("2"));

  const operations = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "platform-operations").query(sql, [...values]);
    // Each host knows of it when what it read is a second old.
    await pause(1_100);
  };
  const rule = (surface: Row) =>
    operations(
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
          effective_from, created_at, updated_at)
        VALUES ('pol_joining', 'platform-operations.rate-limits', 'platform-operations', 'rate limits', 'active', $1,
          '2026-12-01', '2026-12-01', '2026-12-01')
        ON CONFLICT (document_id) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ surfaces: { "public-presence.waitlist.submit": surface } })],
    );
  await rule({ max: 3 });
  await often("3", 3);
  await rule({ disabled: true });
  for (let n = 1; n <= 22; n += 1) await compare.same(`request ${n} that is not counted`, 400, from("3"));
  await operations("DELETE FROM platform_policy_documents WHERE document_id = 'pol_joining'");
  for (const name of ["4", "5"]) await compare.same(`a request of ${name}, as before`, 400, from(name));
}

/** Somebody else is quicker, or the host dies, and whoever joins asks again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  /** Asks while somebody else has not finished storing these. */
  const beside = async (
    name: string,
    status: 200 | 409,
    ask: ReturnType<typeof joins>,
    streamId: string,
    expectedVersion: number | "no_stream",
    told: Parameters<typeof written>[0],
  ) => {
    await blocking(
      bench,
      (client: PgPoolClient, side: Side) =>
        createPostgresEventStore({ pool: databases.on(side, own) }).appendToStreamsInTransaction(client, [
          { streamId, expectedVersion, context: visitor, events: written(told) },
        ]),
      async (release) => {
        const answer = compare.same(name, status, ask, minted);
        await waiting(bench, own);
        await release();
        await answer;
      },
      own,
    );
    await align(bench, own);
  };
  // The address is given to another signup meanwhile, and whoever joins then has that one.
  const other = await early(bench);
  const kept = { signupId: other, answersKeyDigest: "0".repeat(64), reservedAt: ago(minute) };
  const before = await stored(bench);
  const address = streamOfAddress(named("beside"));
  await beside("joining beside the same address", 200, joins(bench, "beside"), address, "no_stream", [
    ["address.reserved", kept],
  ]);
  compare.note("joining beside the same address", (await stored(bench)) === before + 1 ? null : "is stored twice");
  await joined(bench, "wants-news");
  const wants = usual(mail("wants-news"));
  const admitted = { signupId: wants, waveNumber: 1, invitationId: "wvi_1", admittedAt: ago(minute) };
  const quiet = { marketingConsent: false };
  await beside("no news beside somebody else", 409, joins(bench, "wants-news", quiet), streamOf(wants), 2, [
    ["signup.admitted", admitted],
  ]);
  await again(bench, "wants-news", quiet, 4, 1);

  const [typescript, native] = [databases.on("typescript", own), databases.on("native", own)];
  const inAddress = (name: string): Caught => ({
    ...inserted(name),
    when: `NEW.stream_id = '${streamOfAddress(named(name))}'`,
  });
  for (const [title, name, caught, isStored] of [
    ["the address", "died-first", inAddress, false],
    ["the signup", "died-later", (name: string) => inserted(usual(mail(name))), false],
    ["the commit", "died-last", (name: string) => atCommit(usual(mail(name))), true],
  ] as const) {
    const ask = joins(bench, name);
    const start = await stored(bench);
    const undo = [await trap(native, !isStored, caught(name))];
    if (!isStored) undo.push(await trap(typescript, true, caught(name)));
    await compare.alone(`joining on the other side at ${title}`, "typescript", ask, "front", isStored ? 201 : 500);
    await dies(bench, title, ask);
    await bench.restart();
    if (!isStored) {
      await compare.alone(`joining, refused by the database at ${title}`, "native", ask, "front", 500);
      compare.note(`joining at ${title}`, (await stored(bench)) === start ? null : "is stored in part");
    }
    for (const drop of undo) await drop();
    await align(bench, own);
    if (isStored) {
      await until("the signup", async () => (await stored(bench)) === start + 4);
      await paired(bench, name);
    } else await joined(bench, name);
    for (const door of ["front", "back"] as const) await again(bench, name, {}, 2, 0, door);
  }
  await bench.sync();
}

/** Many at once with one address make one signup, and only one of them is given its key. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const many = Array.from({ length: crowded }, (_, n) => n);
  const idsOf = (answers: readonly Answer[]) => new Set(answers.map((answer) => answer.json<Joined>().id)).size;
  for (let round = 0; round < 4; round += 1) {
    const name = `crowd-${round}`;
    const title = `one address many times, ${round}`;
    const asks = many.map(() => joins(bench, name));
    const answers = await atOnce(bench, title, [200, 201], asks);
    const first = answers.filter(({ status }) => status === 201).length;
    const { rows } = await databases.on("native", own).query<{ found: number }>(
      `SELECT count(*)::integer AS found FROM event_store_events
        WHERE event_type = '${own}.waitlist-signup.recorded' AND payload->>'email' = $1`,
      [mail(name)],
    );
    const told = [first, idsOf(answers), rows[0]!.found];
    compare.note(title, told.every((count) => count === 1) ? null : JSON.stringify(told));
  }
  // Each two of these have one usual id.
  const pairs = many.map((n) => joins(bench, `pair-${n >> 1}${n % 2 ? "b]" : "a~"}`));
  const answers = await atOnce(bench, "many addresses at once", [201], pairs);
  compare.note("many addresses at once", idsOf(answers) === crowded ? null : `have ${idsOf(answers)} ids`);
}
