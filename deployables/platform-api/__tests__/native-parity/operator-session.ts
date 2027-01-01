import { createHash, randomBytes } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { strike, trap, until, type Caught } from "./collections-failures";
import { readable, type Answer, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { signedIn } from "./settlement-adjusting";

type Headers = Readonly<Record<string, string>>;

const admin: CallerName = "platform admin";
const own = "/api/public/catalog/operator-session";
const table = "catalog_operator_session_grants";
const minute = 60_000;
/** Where the callers' pages are: a name under `.test` is reached in plaintext. */
const page: Headers = { origin: `http://${publicHost}`, "sec-fetch-site": "same-origin" };
const minted: string[] = [];

const status = ({ at }: Bench, caller: CallerName = admin): Ask => at("/operator-session", caller);
const disconnect = ({ at }: Bench, headers: Headers = page, caller: CallerName = admin): Ask =>
  at("/operator-session", caller, { method: "DELETE", headers });
const mint = ({ at }: Bench, headers: Headers = page, caller: CallerName = admin): Ask =>
  at("/operator-session/grant", caller, { method: "POST", headers });
const unpair = (grant: string | undefined, more: Partial<Ask> = {}): Ask => ({
  method: "DELETE",
  path: `${own}/grant`,
  headers: grant === undefined ? {} : { authorization: `Bearer ${grant}` },
  ...more,
});

/** A process counts for itself how often it was asked. New ones have counted nothing. */
const anew = (bench: Bench) => bench.waitForHandledEvents(false);

const grantOf = ({ json }: Answer) => {
  const { grant } = json<{ grant: string }>();
  minted.push(grant);
  return grant;
};
/** A grant is another one on each side, and has to look like one. */
const without = ({ text }: Answer) =>
  readable(text).replace(/"grant":"[A-Za-z0-9_-]{43}"/u, '"grant":"one that is told once"');
const bySide = ({ typescript, native }: Answers) => ({ typescript: grantOf(typescript), native: grantOf(native) });

/** Makes a grant on both sides, which only its maker is told, and of which only the hash is stored. */
async function make(bench: Bench, name: string) {
  const { compare, databases } = bench;
  const grants = bySide(await compare.same(name, 200, mint(bench), { told: without }));
  compare.note(`${name}, the grants`, grants.typescript === grants.native ? "are one" : null);
  for (const side of sides) {
    const { rows } = await databases
      .on(side, "catalog")
      .query<{ hash: string }>(`SELECT encode(token_hash, 'hex') AS hash FROM ${table} WHERE revoked_at IS NULL`);
    const hash = createHash("sha256").update(grants[side]).digest("hex");
    compare.note(`${name}, ${side}`, rows.length === 1 && rows[0]!.hash === hash ? null : "is not what is stored");
  }
  return grants;
}

/** Every grant there ever was. The hashes are looked at where one is made. */
const stored = ({ compare, databases }: Bench, name: string) =>
  compare.rows(
    name,
    (side) => databases.on(side, "catalog"),
    `SELECT (to_jsonb(g) - 'token_hash')::text AS row FROM ${table} g ORDER BY created_at, id`,
  );
const living = async ({ databases }: Bench, side: Side) =>
  (
    await databases
      .on(side, "catalog")
      .query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table} WHERE revoked_at IS NULL`)
  ).rows[0]!.count;

const append = async ({ databases }: Bench, member: number, eventType: string, payload: object) => {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${id("mbr", member)}`,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
      } as never,
      events: [{ eventType: `identity.membership.${eventType}`, payload: payload as never }],
    });
};
const granted = (member: number, more: object = {}) => ({
  membershipId: id("mbr", member),
  userId: id("usr", member),
  accountId: accounts.platform,
  roleKey: "platform-admin",
  ...more,
});

/** Only the platform's own operators come through, and one of their agents to the read alone. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  const agent = "platform admin's agent of the catalog only";
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const caller = fixture.callers[name];
    const read = refusal(caller, "catalog.view") ?? 200;
    await compare.same(`the grant there is, by ${name}`, read, status(bench, name));
    // The TypeScript API wants what a change wants of whoever asks for the head.
    const head: Ask = { ...status(bench, name), method: "HEAD" };
    if (read === 200) await compare.alone(`the head of it, by ${name}`, "native", head, "front", 200);
    else await compare.same(`the head of it, by ${name}`, read, head);
    const change = refusal(caller, "catalog.manage") ?? 200;
    // Whoever may is told to try later, because nothing is stored of their membership yet.
    await compare.same(`a grant by ${name}`, change === 200 ? 503 : change, mint(bench, page, name));
    await compare.same(`the end of it by ${name}`, change, disconnect(bench, page, name));
    await compare.same(`the end of one's own, by ${name}`, 401, unpair(undefined, { headers: caller.headers }));
  }
  await compare.same("the grant there is, by an agent", 200, status(bench, agent));
  await stored(bench, "nothing yet");
}

/** The stream of the membership alone decides, not the role a session was given. */
export async function makers(bench: Bench) {
  const { compare, databases } = bench;
  await anew(bench);
  const all = async (name: string, may: boolean, refused = 403) => {
    if (may) await make(bench, name);
    else await compare.same(name, refused, mint(bench));
    await stored(bench, `${name}, all grants`);
  };
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "identity").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await append(bench, 9, "granted", granted(9));
  await all("an operator", true);
  await append(bench, 9, "role-changed", { roleKey: "owner" });
  await all("one with another role", false);
  await append(bench, 9, "role-changed", { roleKey: "platform-admin" });
  await all("one with the role again", true);
  await append(bench, 9, "revoked", {});
  await all("one whose membership was revoked", false);
  await append(bench, 9, "reinstated", {});
  await all("one whose membership was reinstated", true);
  for (const [name, more] of [
    ["one whose membership is another user's", { userId: id("usr", 1) }],
    ["one whose membership is in another account", { accountId: accounts.owner }],
  ] as const) {
    await append(bench, 9, "granted", granted(9, more));
    await all(name, false);
  }
  await append(bench, 9, "granted", granted(9, { membershipId: "" }));
  await all("one whose membership has no id", false, 503);
  await append(bench, 9, "granted", granted(9));
  await all("an operator again", true);
  await rename("event_store_events", "event_store_events_away");
  await all("one whose membership cannot be read", false, 503);
  await rename("event_store_events_away", "event_store_events");
  await all("one whose membership can be read again", true);
}

/** The native host turns a change from another site's page away before a route sees it, as everywhere. */
export async function turnedAway({ compare }: Bench, name: string, ask: Ask) {
  const { status, text } = await compare.alone(name, "native", ask);
  const isIt = status === 403 && text.includes("Cross-site request refused.");
  compare.note(name, isIt ? null : `is ${status} ${text.slice(0, 200)}`);
}

/** Refused before anything is counted or looked up, one after the other. */
export async function pages(bench: Bench) {
  const { compare } = bench;
  await anew(bench);
  const refused = [
    ["no origin", {}],
    ["an empty origin", { origin: "" }],
    ["no page", { origin: "null" }],
    ["the origin under TLS", { origin: `https://${publicHost}` }],
    ["the origin with a slash", { origin: `http://${publicHost}/` }],
    ["the origin in capitals", { origin: `http://${publicHost.toUpperCase()}` }],
    ["another port", { origin: `http://${publicHost}:8080` }],
    ["another origin", { origin: "https://shop.example" }],
    ["the name a proxy gave", { origin: "https://shop.example", "x-forwarded-host": "shop.example" }],
  ] as const;
  for (const [name, headers] of refused)
    for (const ask of [mint, disconnect])
      await compare.same(`${ask.name} with ${name}`, 403, ask(bench, { "sec-fetch-site": "same-origin", ...headers }));
  const elsewhere: readonly Readonly<Record<string, string>>[] = [
    { ...page, "sec-fetch-site": "cross-site" },
    { ...page, "sec-fetch-site": "same-site" },
    { origin: "https://shop.example" },
    { origin: "null" },
  ];
  for (const ask of [mint, disconnect]) {
    await compare.alone(
      `${ask.name} from another site`,
      "typescript",
      ask(bench, { ...page, "sec-fetch-site": "cross-site" }),
      "front",
      403,
    );
    for (const headers of elsewhere)
      await turnedAway(bench, `${ask.name} with ${JSON.stringify(headers)}`, ask(bench, headers));
  }
  await compare.same("the end without a word of the site", 200, disconnect(bench, { origin: page.origin! }));
  for (const site of ["same-origin", "none"])
    await compare.same(`the end from ${site}`, 200, disconnect(bench, { ...page, "sec-fetch-site": site }));
  await compare.same("a read from another site", 200, {
    ...status(bench),
    headers: { ...status(bench).headers, origin: "https://shop.example", "sec-fetch-site": "cross-site" },
  });

  for (const [n, since, answered] of [
    [401, 9 * minute, 200],
    [402, 11 * minute, 400],
    [403, -minute, 400],
  ] as const) {
    const person = await signedIn(bench, n, since);
    for (const [method, path] of [
      ["DELETE", "/api/catalog/operator-session"],
      ["POST", "/api/catalog/operator-session/grant"],
    ] as const) {
      const name = `${method} ${since / minute} minutes after signing in`;
      // Nothing is stored of this one's membership either.
      const expected = method === "POST" && answered === 200 ? 503 : answered;
      await compare.same(name, expected, { method, path, headers: { ...page, ...person } });
      // Where the change comes from is looked at first.
      await compare.same(`${name}, from nowhere`, 403, { method, path, headers: person });
    }
    await compare.same(`a read ${since / minute} minutes after signing in`, 200, {
      path: "/api/catalog/operator-session",
      headers: person,
    });
  }
}

export async function lives(bench: Bench) {
  const { compare, databases } = bench;
  await anew(bench);
  const shown = (name: string) => compare.same(`the grant there is, ${name}`, 200, status(bench));
  const every = (sql: string) => Promise.all(sides.map((side) => databases.on(side, "catalog").query(sql)));

  const first = await make(bench, "a first grant");
  await shown("once it is made");
  const second = await make(bench, "a second grant");
  await compare.same("the end of the one that was replaced", 401, (side) => unpair(first[side]));
  await shown("once it was replaced");
  await compare.same("the end of the other", 200, (side) => unpair(second[side]));
  await shown("once it ended itself");
  await compare.same("its end once more", 401, (side) => unpair(second[side]));
  await compare.same("a disconnection of nothing", 200, disconnect(bench));

  const third = await make(bench, "a third grant");
  await compare.same("a disconnection", 200, disconnect(bench));
  await shown("once it was disconnected");
  await compare.same("the end of one that was disconnected", 401, (side) => unpair(third[side]));

  const fourth = await make(bench, "a grant nobody uses");
  await every(`UPDATE ${table} SET idle_expires_at = clock_timestamp() - interval '1 second',
      created_at = '2026-11-01T00:00:00.123987Z', last_used_at = '2026-11-01T00:00:00.999999Z' WHERE revoked_at IS NULL`);
  await shown("once it was left alone for too long");
  await compare.same("the end of one that was left alone", 401, (side) => unpair(fourth[side]));
  await make(bench, "a grant in place of one that was left alone");
  await stored(bench, "all grants");

  // Either host ends what the other one made.
  const ofFront = await compare.same("a grant from the front", 200, mint(bench), { told: without });
  const front = bySide(ofFront);
  await compare.same("its end at the back", 200, (side) => unpair(front[side]), { door: "back" });
  const back = bySide(await compare.same("a grant from the back", 200, mint(bench), { door: "back", told: without }));
  await compare.same("its end at the front", 200, (side) => unpair(back[side]));
  await stored(bench, "all grants of either host");
}

export async function strangers(bench: Bench) {
  const { compare } = bench;
  await anew(bench);
  const grants = await make(bench, "a grant that stays");
  const one = randomBytes(32).toString("base64url");
  const bearing = (authorization: string): Partial<Ask> => ({ headers: { authorization } });
  await compare.same("a grant nobody made", 401, unpair(one));
  await compare.same("no grant", 401, unpair(undefined));
  for (const [name, written] of [
    ["another scheme", (grant: string) => `Basic ${grant}`],
    ["a scheme in small letters", (grant: string) => `bearer ${grant}`],
    ["two spaces", (grant: string) => `Bearer  ${grant}`],
    ["no scheme", (grant: string) => grant],
    ["a longer one", (grant: string) => `Bearer ${grant}A`],
    ["a shorter one", (grant: string) => `Bearer ${grant.slice(1)}`],
    ["one with padding", (grant: string) => `Bearer ${grant}=`],
    ["one in another alphabet", (grant: string) => `Bearer +${grant.slice(1)}`],
    ["two of them", (grant: string) => `Bearer ${grant}, Bearer ${grant}`],
  ] as const)
    await compare.same(`a grant sent as ${name}`, 401, (side) => unpair(undefined, bearing(written(grants[side]))));
  await compare.same("a grant in the address", 401, (side) => ({
    ...unpair(undefined),
    path: `${own}/grant?grant=${grants[side]}`,
  }));
  await compare.same("a grant with spaces around it", 200, (side) =>
    unpair(undefined, bearing(`Bearer ${grants[side]}  `)),
  );
  // The extension may read this host, so its browser says "none". Without that right it is another site.
  const its = await make(bench, "a grant that the extension ends");
  const extension = (site: string) => (side: Side) =>
    unpair(undefined, {
      headers: {
        authorization: `Bearer ${its[side]}`,
        origin: "chrome-extension://abcdefghijklmnop",
        "sec-fetch-site": site,
      },
    });
  await turnedAway(bench, "the end of one's own from another site", extension("cross-site")("native"));
  await compare.same("the end of one's own by the extension", 200, extension("none"));
  // It is no way to the operators' own routes.
  const next = await make(bench, "a grant that is no session");
  for (const [method, path] of [
    ["GET", "/api/catalog/operator-session"],
    ["DELETE", "/api/catalog/operator-session"],
    ["POST", "/api/catalog/operator-session/grant"],
  ] as const)
    await compare.same(`${method} ${path} with a grant`, 401, (side) => ({
      method,
      path,
      headers: { ...page, authorization: `Bearer ${next[side]}` },
    }));
  await stored(bench, "all grants after strangers");
}

export async function bodies(bench: Bench) {
  const { compare } = bench;
  await anew(bench);
  const grants = await make(bench, "a grant that bodies do not end");
  for (const body of ["{}", " ", "null", "x".repeat(2_000_000)]) {
    const name = `a body of ${body.length}`;
    await compare.same(`a grant with ${name}`, 400, { ...mint(bench), body });
    await compare.same(`a disconnection with ${name}`, 400, { ...disconnect(bench), body });
    await compare.same(`the end of one's own with ${name}`, 400, (side) => unpair(grants[side], { body }));
    // The grant is looked at before the body is.
    await compare.same(`the end of none with ${name}`, 401, unpair(undefined, { body }));
  }
  await compare.same("a disconnection with an empty body", 200, { ...disconnect(bench), body: "" });
  await stored(bench, "all grants after bodies");
}

/** Whoever comes at once waits for a turn, and one grant is left. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  await anew(bench);
  const three = [0, 1, 2];
  const makers = await Promise.all(three.map(() => compare.ask(mint(bench))));
  for (const side of sides) {
    const answers = makers.map((answers) => answers[side]);
    const made = answers.filter((answer) => answer.status === 200).map(grantOf);
    compare.note(`grants at once, ${side}`, new Set(made).size === 3 ? null : `${answers.map((one) => one.status)}`);
    compare.note(`grants alive, ${side}`, (await living(bench, side)) === 1 ? null : "are not one");
  }
  // Half of them at the TypeScript API behind the native host, which has the same turns.
  const mixed = await Promise.all(
    [...three, 3].map((n) => compare.alone("a grant at either host", "native", mint(bench), n % 2 ? "back" : "front")),
  );
  const made = mixed.filter((answer) => answer.status === 200).map(grantOf);
  compare.note("grants at either host", new Set(made).size === 4 ? null : `${mixed.map((one) => one.status)}`);
  compare.note("grants alive at either host", (await living(bench, "native")) === 1 ? null : "are not one");
  // The TypeScript side makes as many, so that both have the same rows.
  for (const _ of mixed)
    grantOf(await compare.alone("as many on the other side", "typescript", mint(bench), "front", 200));

  const grants = await make(bench, "a grant that is ended by three");
  const ends = await Promise.all(three.map(() => compare.ask((side) => unpair(grants[side]))));
  for (const side of sides) {
    const told = ends.map((answers) => answers[side].status).sort();
    compare.note(`one grant ended by three, ${side}`, `${told}` === "200,401,401" ? null : `${told}`);
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Takes the lock everyone waits for, on both sides. */
async function held({ databases }: Bench, during: () => Promise<void>) {
  const clients = await Promise.all(sides.map((side) => databases.on(side, "catalog").connect()));
  try {
    for (const client of clients) await client.query("SELECT pg_advisory_lock(84518450)");
    await during();
  } finally {
    for (const client of clients) {
      await client.query("SELECT pg_advisory_unlock(84518450)");
      client.release();
    }
  }
}

const unknown = () => randomBytes(32).toString("base64url");

/** What nobody has or what was ended needs no turn. What ran out does, because it may be renewed just then. */
async function renewing(bench: Bench) {
  const { compare, databases } = bench;
  const ended = await make(bench, "a grant that is replaced");
  const grants = await make(bench, "a grant that is being renewed");
  const expire = `UPDATE ${table} SET idle_expires_at = clock_timestamp() - interval '1 second' WHERE revoked_at IS NULL`;
  const renew = `UPDATE ${table} SET idle_expires_at = clock_timestamp() + interval '30 days' WHERE revoked_at IS NULL`;
  const clients = await Promise.all(sides.map((side) => databases.on(side, "catalog").connect()));
  const all = async (sql: string) => {
    for (const client of clients) await client.query(sql);
  };
  try {
    await all(expire);
    await all("BEGIN");
    await all("SELECT pg_advisory_xact_lock(84518450)");
    await all(renew);
    const began = Date.now();
    await compare.same("the end of a grant nobody made, without a turn", 401, unpair(unknown()));
    await compare.same("the end of one that was replaced, without a turn", 401, (side) => unpair(ended[side]));
    compare.note("how long these wait", Date.now() - began < 4_000 ? null : `${Date.now() - began} ms`);
    let isAnswered = false;
    const end = compare
      .same("the end of one that is renewed meanwhile", 200, (side) => unpair(grants[side]))
      .finally(() => (isAnswered = true));
    await pause(1_000);
    compare.note("the end of one that is renewed meanwhile", isAnswered ? "did not wait" : null);
    await all("COMMIT");
    await end;
  } finally {
    await all("ROLLBACK");
    for (const client of clients) client.release();
  }
}

export async function waits(bench: Bench) {
  const { compare } = bench;
  await anew(bench);
  let four: Promise<Answers>[] = [];
  await held(bench, async () => {
    four = [0, 1, 2, 3].map(() => compare.same("one that waits", 200, status(bench)));
    await pause(1_000);
    await compare.same("a fifth at once", 429, status(bench));
    await compare.same("a fifth that has no grant", 401, unpair(undefined));
    await compare.same("a fifth whose grant nobody made", 401, unpair(unknown()));
  });
  await Promise.all(four);
  await renewing(bench);
  await held(bench, async () => {
    const began = Date.now();
    await compare.same("one that waits for too long", 503, mint(bench));
    compare.note("how long it waits", Date.now() - began >= 4_500 ? null : `${Date.now() - began} ms`);
  });
  await compare.same("one after them", 200, status(bench));
  await stored(bench, "all grants after waiting");
}

const ending: Caught = { table, on: `BEFORE UPDATE ON ${table}`, when: "NEW.revoked_at IS NOT NULL" };
const adding: Caught = { table, on: `BEFORE INSERT ON ${table}`, when: "true" };

/** Nothing of a change stays that was not told, but for one whose commit was sent. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  await anew(bench);
  const unread = await make(bench, "a grant whose end fails");
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename(table, `${table}_away`);
  await compare.same("the end of a grant that cannot be looked up", 503, (side) => unpair(unread[side]));
  await rename(`${table}_away`, table);
  for (const [name, write] of [
    ["the end of the last one", ending],
    ["the new one", adding],
  ] as const) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "catalog"), true, write)));
    await compare.same(`a grant when ${name} cannot be written`, 503, mint(bench));
    for (const drop of undo) await drop();
    await stored(bench, `all grants when ${name} was not written`);
  }
  await compare.same("what is there after that", 200, status(bench));

  const before = await living(bench, "native");
  await strike(bench, "catalog", "a grant that is not stored", mint(bench), adding, false);
  compare.note("the grant there was", (await living(bench, "native")) === before ? null : "is gone");
  const commit: Caught = {
    table,
    kind: "CONSTRAINT",
    on: `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
  };
  await strike(bench, "catalog", "a grant that is stored", mint(bench), commit, true);
  await until("a grant nobody was told", async () => (await living(bench, "native")) === 1);
  // The TypeScript side makes as many, so that both have the same rows.
  grantOf(await compare.alone("as many on the other side", "typescript", mint(bench), "front", 200));
  await make(bench, "a grant after that");
  await stored(bench, "all grants after failures");
}

/** Each process counts for itself, so new ones are asked. */
export async function limits(bench: Bench) {
  const { compare, databases } = bench;
  await anew(bench);
  const grants = await make(bench, "a grant that cannot be ended");
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "catalog"), true, ending)));
  for (let n = 1; n <= 6; n += 1) await compare.same(`its end, time ${n}`, 503, (side) => unpair(grants[side]));
  await compare.same("its end, time 7", 429, (side) => unpair(grants[side]));
  for (const drop of undo) await drop();
  await compare.same("another request", 200, status(bench));

  await anew(bench);
  for (let n = 1; n <= 119; n += 1) await compare.ask(status(bench));
  await compare.same("the last one of a minute", 200, status(bench));
  await compare.same("one too many", 429, status(bench));
  await compare.same("one too many with the grant", 429, (side) => unpair(grants[side]));
  // These are refused before they count.
  await compare.same("one without a grant", 401, unpair(undefined));
  await compare.same("one with a grant nobody made", 401, unpair(unknown()));
  await compare.same("one from another site", 403, mint(bench, {}));
  await compare.same("one by nobody", 401, status(bench, "nobody"));

  await anew(bench);
  const last = await make(bench, "a grant that ends after many that are none");
  for (let n = 1; n <= 130; n += 1) {
    const answers = await compare.ask((side) => unpair(n % 2 ? unknown() : grants[side]));
    for (const side of sides)
      compare.note(`one of many, ${side}`, answers[side].status === 401 ? null : `is ${answers[side].status}`);
  }
  await compare.same("the end of the live one after them", 200, (side) => unpair(last[side]));
  await anew(bench);
}

/** What the extension is asked for and sends is the TypeScript API's to answer. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  const grant = randomBytes(32).toString("base64url");
  const headers = { authorization: `Bearer ${grant}` };
  const batch = "00000000-0000-4000-8000-000000000001";
  for (const [method, path] of [
    ["GET", "/observation-requests/current"],
    ["PUT", `/observation-batches/${batch}/parts/0`],
    ["POST", `/observation-batches/${batch}/complete`],
    ["POST", "/scope-observations/tcgplayer-set-names"],
    ["POST", "/catalog-observations/tcgplayer-sealed-products"],
  ] as const) {
    const ask: Ask = { method, path: `${own}${path}`, headers, ...(method === "GET" ? {} : { body: {} }) };
    const { typescript, native } = await compare.ask(ask);
    compare.note(
      `${method} ${path}`,
      typescript.status === native.status && typescript.text === native.text
        ? null
        : `${typescript.status} ${typescript.text} is ${native.status} ${native.text}`,
    );
    compare.note(
      `${method} ${path} here`,
      native.headers["content-security-policy"] === typescript.headers["content-security-policy"] ? null : "is native",
    );
  }
}

/** Neither the logs nor what is exported hold a grant or a session. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/catalog/operator-session"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of [...fixture.secrets, ...minted])
      compare.note(name, text.includes(secret) ? "hold a secret" : null);
  }
  compare.note("the grants that were made", minted.length > 20 ? null : `${minted.length}`);
}
