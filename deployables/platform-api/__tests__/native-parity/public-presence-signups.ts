import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { align, blocking, events, waiting } from "./identity-attempts";
import { expected } from "./payments-reads";
import { checks, emailPolicy, launch, person, policy, type Row } from "./public-presence-fixtures";
import { elsewhere, operator, paths } from "./public-presence-reads";
import { everywhere, own, tables } from "./public-presence-stored";
import { leaves } from "./public-presence-writes";
import { ago, day, minute } from "./times";

type Data = Readonly<Record<string, JsonValue>>;
export type Event = readonly [kind: string, data: Data];
type Saved = Readonly<{ version: number }>;

const quality = (one: string) => `/waitlist/${one}/cohort-quality`;
const admission = (wave: string | number) => `/admin/waitlist/waves/${wave}/admit`;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
/** What the browser that signed up was answered, of which the context keeps a digest alone. */
const keyOf = (one: string) => `the-key-of-${one}`;
/** Each request comes from an address of its own. One with parts shows the key, unless it shows another. */
const say = ({ at }: Bench, one: string, body?: unknown) => {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  const shown = isObject ? { answersKey: keyOf(one), ...body } : body;
  return elsewhere(at(quality(one), "nobody", { method: "POST", body: shown }));
};
const letIn = ({ at }: Bench, wave: string | number, body?: unknown) =>
  at(admission(wave), operator, { method: "POST", body });
export const stored = (bench: Bench) => events(bench, "native", own);
export const streamOf = (one: string) => `${own}.waitlist-signup-${one}`;
export const streamOfAddress = (one: string) => `${own}.waitlist-address-${digest(`${one}@example.test`)}`;

export const visitor = {
  tenantId: "tnt_public_presence",
  audit: { performedByUserId: "usr_public_presence", forAccountId: "acc_public_presence" },
} as unknown as EventStoreContext;

const sold = { games: ["pokemon"], hasStoreLink: true, storeUrl: "https://shop.example.test/a", inventorySize: null };
export const signed = (one: string, change: Data = {}): Event => [
  "signup.recorded",
  {
    signupId: one,
    email: `${one}@example.test`,
    role: "sell",
    interests: [],
    emailConsentAcceptedAt: ago(day),
    marketingConsentAcceptedAt: null,
    source: {
      pagePath: "/",
      referrer: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
    },
    referredBySignupId: null,
    cohortQuality: sold,
    recordedAt: ago(day),
    ...change,
  },
];
export const written = (told: readonly Event[]) =>
  told.map(([kind, payload]) => ({ eventType: `${own}.waitlist-${kind}`, payload }));

/** Stores the first events of a stream on both sides. */
export async function tell({ databases }: Bench, streamId: string, told: readonly Event[]) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, own) }).appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: visitor,
      events: written(told),
    });
}

let made = 0;
/** Somebody new who signed up, with what happened to them since, and nothing kept of their address. */
export async function early(bench: Bench, change: Data = {}, since: readonly Event[] = []) {
  made += 1;
  const one = `wls_told${made}`;
  await tell(bench, streamOf(one), [signed(one, change), ...since]);
  return one;
}

/** The same with their address, which names the signup and the key it was answered with. */
async function begun(bench: Bench, change: Data = {}, since: readonly Event[] = [], reserved: Data = {}) {
  const one = await early(bench, change, since);
  const kept = { signupId: one, answersKeyDigest: digest(keyOf(one)), reservedAt: ago(day), ...reserved };
  await tell(bench, streamOfAddress(one), [["address.reserved", kept]]);
  return one;
}

/** What says nothing new or cannot be stores nothing. */
export async function untold(bench: Bench) {
  const { compare } = bench;
  const one = await begun(bench);
  const before = await stored(bench);
  for (const [name, body] of [
    ["no parts", {}],
    ["what nobody asks for", { more: 1, role: "buy" }],
    ["games that are a text", { games: "yu-gi-oh" }],
    ["games that are null", { games: null }],
    ["what they said before", sold],
    ["the same in other words", { games: ["chess", "pokemon", ["pokemon"], null], hasStoreLink: "no" }],
  ] as const) {
    const { native } = await compare.same(`a seller tells ${name}`, 200, say(bench, one, body));
    expected(bench, `a seller tells ${name}`, native, () => native.json<Saved>().version, 1);
  }
  for (const id of ["wls_nobody", person(5), "1", "wls_", "wls_A", "wls_%C3%A9", `${one}%20`])
    await compare.same(`what ${id} sells`, 400, say(bench, id, { games: [] }));
  // The native host leaves a path with a zero to the TypeScript API.
  await compare.same("what a zero sells", 400, say(bench, "wls_%00", {}), { relayed: true });
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["a list", "[]"],
    ["null", "null"],
    ["a text", '"games"'],
    ["a number", "1"],
    ["a truth", "true"],
  ] as const)
    await compare.same(`a seller tells ${name}`, 400, say(bench, one, body));
  // The TypeScript API fails at these: a value without a text, and a text the database does not hold.
  for (const [name, body] of [
    ["a game without a text", { games: [{ toString: 1 }] }],
    ["of a shop with a zero", { storeUrl: "https://a.b\0c" }],
    ["of a shop with half a character", `{"answersKey":"${keyOf(one)}","storeUrl":"https://a.b\\ud800c"}`],
  ] as const) {
    await compare.alone(`a seller tells ${name}`, "typescript", say(bench, one, body), "front", 500);
    const told = await compare.alone(`a seller tells ${name}`, "native", say(bench, one, body), "front", 400);
    const { code } = told.json<{ error: Row }>().error;
    compare.note(`a seller tells ${name}`, code === "validation_failed" ? null : `is refused as ${String(code)}`);
  }
  // A history nobody writes.
  const odd = await begun(bench, {}, [["signup.parked", {}]]);
  await compare.same("an odd history", 500, say(bench, odd, { games: [] }));
  const now = await stored(bench);
  compare.note("what was refused", now === before + 3 ? null : `stored ${now - before - 3}`);
  await align(bench, own);
  await bench.sync();
  // No wave can let that one in, so nobody finds them in the line.
  await everywhere(bench, `DELETE FROM ${tables.signups} WHERE signup_id = $1`, [odd]);
}

/** Whoever does not show the key of a signup changes nothing of it, and does not learn whether there is one. */
export async function strangers(bench: Bench) {
  const { compare } = bench;
  const [one, other, buyer] = [await begun(bench), await begun(bench), await begun(bench, { role: "buy" })];
  const unkept = await early(bench);
  // This address was given to another signup, and that one has the key of this.
  const moved = await begun(bench, {}, [], { signupId: other });
  const before = await stored(bench);
  const refused: string[] = [];
  for (const [name, id, answersKey] of [
    ["without a key", one, undefined],
    ["with a key that is null", one, null],
    ["with a key that is no text", one, [keyOf(one)]],
    ["with an empty key", one, ""],
    ["with a key of their own", one, "another"],
    ["with a key in other letters", one, keyOf(one).toUpperCase()],
    ["with the digest of the key", one, digest(keyOf(one))],
    ["with the key of another", one, keyOf(other)],
    ["who buys, with the key of another", buyer, keyOf(other)],
    ["whose address nobody kept", unkept, keyOf(unkept)],
    ["whose address is another's", moved, keyOf(moved)],
    ["who is not there", "wls_nobody", keyOf("wls_nobody")],
    ["who has a row alone", person(5), keyOf(person(5))],
  ] as const) {
    const { native } = await compare.same(`someone ${name}`, 400, say(bench, id, { games: [], answersKey }));
    refused.push(native.text);
  }
  compare.note("strangers", new Set(refused).size === 1 ? null : "are told more of one than of another");
  compare.note("what strangers told", (await stored(bench)) === before ? null : "was stored");
  for (const id of [one, other]) await compare.same("someone with their own key", 200, say(bench, id, { games: [] }));
  await bench.sync();
}

/** Who may tell what a signup sells, and who may let a wave in. */
export async function writers(bench: Bench) {
  await everyCaller(bench, "nothing", [["POST", quality("wls_nobody"), 400]]);
  await everyCaller(bench, "public-presence.manage", [
    ["POST", admission(4), 400],
    ["POST", admission(2), 409],
  ]);
}

/** What a seller tells one part at a time, and how many events they then have. */
const parts: readonly (readonly [name: string, body: unknown, version: number, holds: Row])[] = [
  [
    "their games",
    { games: ["yu-gi-oh", "pokemon", "yu-gi-oh", "chess", ["magic-the-gathering"]] },
    2,
    { games: ["magic-the-gathering", "pokemon", "yu-gi-oh"], has_store_link: true },
  ],
  ["how much they have", { inventorySize: "2000_plus" }, 3, { inventory_size: "2000_plus" }],
  ["a shop", { storeUrl: "\n HTTPS://Shop.example.test/é?a=1#b\ufeff" }, 4, { has_store_link: true }],
  ["a size nobody has", { inventorySize: "all", games: undefined }, 5, { inventory_size: null }],
  ["no shop", { hasStoreLink: 0 }, 6, { has_store_link: false, store_url: null }],
  ["a shop without one", { storeUrl: "https://a.bc" }, 6, { store_url: null }],
  ["a shop after all", { hasStoreLink: [], storeUrl: "http://a.🐉" }, 7, { store_url: "http://a.🐉" }],
  ["a word for a shop", { storeUrl: "shop" }, 8, { has_store_link: true, store_url: null }],
  ["a shop too long", { storeUrl: `https://a.${"b".repeat(291)}` }, 8, { store_url: null }],
  ["nothing at all", { games: [], hasStoreLink: null, storeUrl: null, inventorySize: null }, 9, { games: [] }],
  ["everything", { ...sold, inventorySize: "under_100" }, 10, { inventory_size: "under_100" }],
];

/** One host stores what the other did not see, and either answers from it. */
export async function told(bench: Bench) {
  const { compare, databases } = bench;
  const one = await begun(bench);
  await bench.sync();
  const search = `${paths.list}?search=${one}`;
  const last = async () => {
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    return Number((await databases.on("native", own).query<{ last: string }>(sql)).rows[0]!.last);
  };
  for (const [n, [name, body, version, holds]] of parts.entries()) {
    const doors = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    // The second time the answer was lost, say.
    for (const door of [...doors, doors[0]]) {
      const { native } = await compare.same(`a seller tells ${name}, ${door}`, 200, say(bench, one, body), { door });
      expected(bench, `a seller tells ${name}, ${door}`, native, () => native.json<Saved>().version, version);
    }
    const read = after(bench, search, { [own]: await last() }, operator);
    if (n === 0) await compare.same("a seller before it is known", 503, read);
    await bench.sync();
    const { native } = await compare.same(`a seller who told ${name}`, 200, read);
    const found = () => {
      const item = native.json<{ items: readonly Row[] }>().items[0]!;
      return Object.keys(holds).map((key) => item[key]);
    };
    expected(bench, `a seller who told ${name}`, native, found, Object.values(holds));
  }

  const buyer = await begun(bench, { role: "buy", cohortQuality: { ...sold, games: [] } });
  const { native: quiet } = await compare.same(
    "a buyer tells of games",
    200,
    say(bench, buyer, { games: ["pokemon"] }),
  );
  expected(bench, "a buyer tells of games", quiet, () => quiet.json<Saved>().version, 1);
  const [, { cohortQuality: _, ...before }] = signed("wls_none");
  const issued = { publicReferralCode: "parity", issuedAt: ago(day) };
  for (const [name, change, since] of [
    ["who said nothing when they signed up", { cohortQuality: null }, []],
    [
      "to whom all of it happened",
      { role: "buy" },
      [
        ["referral-code.issued", issued],
        ["signup.updated", { ...before, role: "both", updatedAt: ago(minute) }],
        ["signup.admitted", { waveNumber: 1, admittedAt: ago(minute) }],
      ],
    ],
  ] as const satisfies readonly (readonly [string, Data, readonly Event[]])[]) {
    // Each event names its signup itself.
    const mine = `wls_told${made + 1}`;
    const names = { signupId: mine, email: `${mine}@example.test`, invitationId: `wvi_1_${mine.slice(4)}` };
    const named = since.map(([kind, data]) => [kind, { ...data, ...names }] as const);
    const version = named.length + 2;
    await begun(bench, change, named);
    for (const door of ["front", "back"] as const) {
      const ask = say(bench, mine, { games: ["disney-lorcana"], inventorySize: "100_to_500" });
      const { native } = await compare.same(`someone ${name}, ${door}`, 200, ask, { door });
      expected(bench, `someone ${name}, ${door}`, native, () => native.json<Saved>().version, version);
    }
  }
  await bench.sync();
  await compare.same("everyone who told something", 200, bench.at(`${paths.list}?search=wls_told`, operator));
}

/** How often one address may tell something, whoever it is and whatever they tell. */
export async function limited(bench: Bench) {
  const { compare, at } = bench;
  const headers = { "x-forwarded-for": "2001:db8:7a11::eeee" };
  const ask = (id: string) => at(quality(id), "nobody", { method: "POST", body: {}, headers });
  for (let n = 0; n < 60; n += 1)
    await compare.same(`something told ${n + 1} times`, 400, ask(n % 2 ? "none" : "wls_nobody"));
  for (const id of ["none", "wls_nobody"]) await compare.same("something told too often", 429, ask(id));
  const asked = at("/waitlist/wls_nobody/referral-summary", "nobody", { headers });
  await compare.same("something asked instead", 404, asked);
}

/** Somebody else changes the signup, or has it for a moment. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const one = await begun(bench);
  const provided = { signupId: one, cohortQuality: { ...sold, games: [] }, providedAt: ago(minute) };
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, own) }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(one),
        expectedVersion: 1,
        context: visitor,
        events: written([["signup.cohort-quality-provided", provided]]),
      },
    ]);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(one)]);
  for (const [name, hold, status] of [
    ["beside somebody else", beside, 409],
    ["after a moment", row, 200],
  ] as const) {
    await blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`a seller tells ${name}`, status, say(bench, one, { games: ["yu-gi-oh"] }));
        await waiting(bench, own);
        await release();
        await answer;
      },
      own,
    );
    await align(bench, own);
  }
  await bench.sync();
}

export const inserted = (one: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.stream_id = '${streamOf(one)}'`,
});
export const atCommit = (one: string): Caught => ({
  ...inserted(one),
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
});

/** The native host dies while a write of its side is caught, and another takes its place. */
export async function dies(bench: Bench, name: string, ask: Ask) {
  const native = bench.databases.on("native", own);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, ask).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    bench.compare.note(`the caller of the host that died at ${name}`, await answer);
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
}

/** The host dies before or while something told is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const [typescript, native] = [databases.on("typescript", own), databases.on("native", own)];
  for (const [name, write, isStored] of [
    ["the event", inserted, false],
    ["the commit", atCommit, true],
  ] as const) {
    const one = await begun(bench);
    const ask = say(bench, one, { games: [] });
    const undo = [await trap(native, !isStored, write(one))];
    if (!isStored) undo.push(await trap(typescript, true, write(one)));
    await compare.alone(`the other side at ${name}`, "typescript", ask, "front", isStored ? 200 : 500);
    await dies(bench, name, ask);
    await bench.restart();
    if (!isStored) await compare.alone(`refused by the database at ${name}`, "native", ask, "front", 500);
    for (const drop of undo) await drop();
    await align(bench, own);
    for (const door of ["front", "back"] as const) {
      const { native: again } = await compare.same(`told again after a death at ${name}, ${door}`, 200, ask, { door });
      expected(bench, `told again after a death at ${name}, ${door}`, again, () => again.json<Saved>().version, 2);
    }
  }

  const one = await begun(bench);
  const ask = say(bench, one, { games: [] });
  const before = await stored(bench);
  const undo = await trap(native, false, inserted(one));
  await holding(native, (caught) => leaves(bench, ask, caught));
  await until("what a caller who left has told", async () => (await stored(bench)) === before + 1);
  await undo();
  await compare.alone("the same on the other side", "typescript", ask, "front", 200);
  await compare.same("what a caller who left has told, again", 200, ask);
  await bench.sync();
}

const ready = {
  checkoutFailureRatePercent: 1.99,
  projectionsNearRealTime: true,
  supportWithinSoloOperatorCapacity: true,
} as const;

/** What is in force from now on. The TypeScript API knows of it when what it read is a second old. */
async function inForce(bench: Bench, value: unknown, status = "active") {
  await everywhere(bench, `UPDATE ${tables.documents} SET value = $1, status = $2 WHERE policy_key = $3`, [
    JSON.stringify(value),
    status,
    policy,
  ]);
  await pause(1_100);
}
const taking = (counts: readonly [number, number, number], change: Row = {}) => ({
  ...launch,
  waves: launch.waves.map((wave, n) => ({ ...wave, inviteCount: counts[n] })),
  operationsGates: { ...launch.operationsGates, ...change },
});

/**
 * Everyone who has a row and no history gets one, with an address of its own because some rows only look like
 * a release check's. The projections, which made none of these rows, pass it over.
 */
async function remembered(bench: Bench) {
  const { databases } = bench;
  await bench.sync();
  await Promise.all(
    sides.map(async (side) => {
      const db = databases.on(side, own);
      const store = createPostgresEventStore({ pool: db });
      const { rows } = await db.query<{ one: string; role: string }>(
        `SELECT signup_id AS one, role FROM ${tables.signups} WHERE NOT EXISTS (SELECT FROM event_store_streams
            WHERE stream_id = '${own}.waitlist-signup-' || signup_id) ORDER BY signup_id COLLATE "C"`,
      );
      for (const { one, role } of rows)
        await store.appendToStream({
          streamId: streamOf(one),
          expectedVersion: "no_stream",
          context: visitor,
          events: written([signed(one, { role })]),
        });
    }),
  );
  await passedOver(bench);
}

async function passedOver({ databases }: Bench) {
  for (const side of sides) {
    const db = databases.on(side, own);
    const last = "(SELECT max(global_position) FROM event_store_events)";
    await db.query(
      `UPDATE event_subscription_checkpoints SET last_global_position = ${last} WHERE source_context_name = $1`,
      [own],
    );
    await db.query(
      `UPDATE event_projection_recovery_markers SET last_global_position = ${last} WHERE projection_key LIKE $1`,
      [`%:${own}:v%`],
    );
  }
}

/** A campaign that brought too few lets nobody in. */
export async function tooFew(bench: Bench) {
  await bench.compare.same("the first wave of a small campaign", 409, letIn(bench, 1));
}

/** Waves are let in, each when it may be, and nobody twice. */
export async function admitted(bench: Bench) {
  const { compare, databases, at } = bench;
  await remembered(bench);
  await inForce(bench, taking([12, 9, 200]));
  const start = await stored(bench);
  for (const wave of ["0", "4", "one", "1.5", "%20", "-1", "1e1"])
    await compare.same(`wave ${wave}`, 400, letIn(bench, wave, ready));
  for (const [name, body] of [
    ["nothing", ""],
    ["blanks", " \n"],
    ["no parts", {}],
    ["no share", { ...ready, checkoutFailureRatePercent: undefined }],
    ["a share too high", { ...ready, checkoutFailureRatePercent: 2 }],
    ["a share that is a word", { ...ready, checkoutFailureRatePercent: "few" }],
    ["a share without an end", { ...ready, checkoutFailureRatePercent: "-Infinity" }],
    ["readers that lag", { ...ready, projectionsNearRealTime: "true" }],
    ["support that is behind", { ...ready, supportWithinSoloOperatorCapacity: 1 }],
  ] as const)
    for (const wave of [2, 3]) await compare.same(`wave ${wave} with ${name}`, 409, letIn(bench, wave, body));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["a list", "[]"],
    ["null", "null"],
    ["a text", '"ready"'],
  ] as const)
    for (const wave of [1, 2]) await compare.same(`wave ${wave} with ${name}`, 400, letIn(bench, wave, body));
  // The TypeScript API fails at a value that is no number and no text.
  const strange = { ...ready, checkoutFailureRatePercent: { toString: 1 } };
  await compare.alone("a share without a number", "typescript", letIn(bench, 1, strange), "front", 500);
  await compare.alone("a share without a number", "native", letIn(bench, 1, strange), "front", 400);

  const soon = new Date(Date.now() + day).toISOString();
  const later = { ...taking([12, 9, 200]), publicLaunchAt: "2099-01-01T00:00:00.000Z" };
  const opening = (place: number, opensAt: string) => ({
    ...later,
    waves: later.waves.map((wave, n) => (n === place ? { ...wave, opensAt } : wave)),
  });
  for (const [name, value, status] of [
    ["that begins tomorrow", opening(2, soon), 409],
    ["of a policy that is none", [], 409],
    [
      "of a policy with a number nobody can read",
      { ...later, waves: later.waves.map((wave) => ({ ...wave, inviteCount: { toString: 1 } })) },
      500,
    ],
  ] as const) {
    await inForce(bench, value);
    await compare.same(`a wave ${name}`, status, letIn(bench, 3, ready));
  }
  // The emails of a wave need our postal address.
  const addressed = async (value: unknown, status = "active") => {
    await everywhere(bench, `UPDATE ${tables.documents} SET value = $1, status = $2 WHERE policy_key = $3`, [
      JSON.stringify(value),
      status,
      emailPolicy,
    ]);
    await pause(1_100);
  };
  await inForce(bench, later);
  const address = { postalAddress: "1 Example Street" };
  for (const [name, value, status] of [
    ["an address of blanks", { postalAddress: " \n" }, "active"],
    ["an address that is a number", { postalAddress: 1 }, "active"],
    ["an address too long", { postalAddress: "a".repeat(301) }, "active"],
    ["an address nobody put in force", address, "inactive"],
  ] as const) {
    await addressed(value, status);
    await compare.same(`a wave with ${name}`, 409, letIn(bench, 3, ready));
  }
  await addressed(address);
  // A day in a form of its own, which only JavaScript reads.
  await inForce(bench, opening(1, "8 August 2026"));
  await compare.alone("a day in words", "typescript", letIn(bench, 2), "front", 409);
  await compare.alone("a day in words", "native", letIn(bench, 2), "front", 500);
  compare.note("waves that were refused", (await stored(bench)) === start ? null : "let somebody in");

  await inForce(bench, taking([12, 9, 200]));
  const first = "wls_0first";
  await everywhere(
    bench,
    `INSERT INTO ${tables.signups} (signup_id, email, role, interests, email_consent_accepted_at, page_path, submitted_at, updated_at)
      VALUES ($1, 'first@example.test', 'buy', '[]', $2, '/', $2, $2)`,
    [first, ago(99 * day)],
  );
  await compare.same("a wave that begins with nobody", 409, letIn(bench, 3, ready));
  await tell(bench, streamOf(first), [signed(first, { email: ` ${checks[0].toUpperCase()} ` })]);
  await compare.same("a wave that begins with a release check", 409, letIn(bench, 3, ready));
  await everywhere(bench, `DELETE FROM ${tables.signups} WHERE signup_id = $1`, [first]);
  await passedOver(bench);

  const lets = async (
    name: string,
    wave: string | number,
    body: unknown,
    count: number,
    more: number,
    door: Door = "front",
  ) => {
    const before = await stored(bench);
    const { native } = await compare.same(name, 201, letIn(bench, wave, body), { door });
    expected(bench, name, native, () => native.json<Row>().admittedCount, count);
    const now = (await stored(bench)) - before;
    compare.note(name, now === more ? null : `stored ${now}`);
    return native.json<Row>();
  };
  await lets("the first wave", 1, "", 12, 12);
  // The answer was lost, say, before and after the rows have it.
  for (const door of ["back", "front"] as const) await lets(`the first wave again, ${door}`, "%201.0", {}, 12, 0, door);
  // Some of these are in the first wave, which no row says yet. Whoever came before them stays.
  const before = await stored(bench);
  await compare.same("a second wave too soon", 409, letIn(bench, 2, ready));
  const some = (await stored(bench)) - before;
  await bench.sync();
  await lets("the first wave once more", 1, "\ufeff\t", 12, 0);
  await lets("the second wave", 2, { ...ready, checkoutFailureRatePercent: "0x1" }, 9, 9 - some, "back");
  await bench.sync();
  await lets("the second wave again", 2, ready, 9, 0);

  // A host dies within a wave, and the next goes on from there.
  await inForce(
    bench,
    taking([12, 9, 30], { requireNearRealTimeProjections: false, maxCheckoutFailureRatePercent: "50" }),
  );
  const [typescript, native] = [databases.on("typescript", own), databases.on("native", own)];
  const line = await native.query<{ one: string }>(
    `SELECT signup_id AS one FROM ${tables.signups} WHERE admitted_wave IS NULL AND email LIKE 'person-%'
      ORDER BY submitted_at LIMIT 1 OFFSET 12`,
  );
  const middle = line.rows[0]!.one;
  const third = { checkoutFailureRatePercent: 49, supportWithinSoloOperatorCapacity: true };
  const undo = [await trap(native, true, inserted(middle)), await trap(typescript, true, inserted(middle))];
  const half = await stored(bench);
  await compare.alone("a wave that breaks on the other side", "typescript", letIn(bench, 3, third), "front", 500);
  await dies(bench, "a wave", letIn(bench, 3, third));
  await bench.restart();
  const kept = (await stored(bench)) - half;
  compare.note("a wave that broke", kept > 0 && kept < 30 ? null : `stored ${kept}`);
  await compare.alone("a wave that breaks again", "native", letIn(bench, 3, third), "front", 500);
  for (const drop of undo) await drop();
  await align(bench, own);
  await lets("a wave that goes on", 3, third, 30, 30 - kept);
  await bench.sync();

  // Many at once, and what holds while no document does.
  await inForce(bench, taking([12, 9, 200]));
  await lets("a large wave", 3, ready, 200, 170, "front");
  await compare.same("the waves before the rows have them", 503, waited(bench, await lastOf(bench)));
  await bench.sync();
  await compare.same("the waves when the rows have them", 200, waited(bench, await lastOf(bench)));
  await inForce(bench, taking([12, 9, 200]), "inactive");
  // One of these was let in when they signed up.
  const { policyDocumentId, configuredInviteCount } = await lets("a first wave as it was at launch", 1, {}, 100, 87);
  const is = JSON.stringify([policyDocumentId, configuredInviteCount]);
  compare.note("a first wave as it was at launch", is === "[null,100]" ? null : `is ${is}`);
  await bench.sync();
  await compare.same("everyone who was let in", 200, at(`${paths.list}?limit=500`, operator));
}

const lastOf = async ({ databases }: Bench) => {
  const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
  return Number((await databases.on("native", own).query<{ last: string }>(sql)).rows[0]!.last);
};
const waited = (bench: Bench, position: number) => after(bench, paths.metrics, { [own]: position }, operator);

export const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", own);
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));
  for (let round = 0; round < 3; round += 1) {
    const one = await begun(bench);
    const same = await atOnce(
      bench,
      "one thing told many times",
      [200, 409],
      many(() => say(bench, one, { games: [] })),
    );
    const isRight = same.some(({ status }) => status === 200);
    compare.note("one thing told many times", isRight ? null : "was never stored");
    const sizes = ["under_100", "100_to_500", "500_to_2000", "2000_plus"];
    const each = many((n) => say(bench, one, { inventorySize: sizes[n % 4], games: n % 2 ? ["pokemon"] : [] }));
    await atOnce(bench, "many things told at once", [200, 409], each);
  }
  await inForce(bench, taking([12, 9, 230]));
  await atOnce(bench, "one wave many times", [201, 409], many(() => letIn(bench, 3, ready)).slice(0, 6));
  await compare.alone("the wave after the crowd", "native", letIn(bench, 3, ready), "front", 201);
  const { rows } = await native.query<{ gaps: string; twice: string }>(
    `SELECT (SELECT count(*) FROM (SELECT stream_id FROM event_store_events e GROUP BY stream_id
          HAVING max(stream_version) <> count(*)
            OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = e.stream_id)) gaps)::text AS gaps,
        (SELECT count(*) FROM (SELECT stream_id FROM event_store_events
          WHERE event_type = '${own}.waitlist-signup.admitted' GROUP BY stream_id HAVING count(*) > 1) twice)::text AS twice`,
  );
  compare.note("after the crowd", rows[0]!.gaps === "0" && rows[0]!.twice === "0" ? null : JSON.stringify(rows[0]));
}
