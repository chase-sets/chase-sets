import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { bare, chosen, count, failingAsks, goodAsks, refusedAsks, wanted } from "./discovery-alerts";
import { ownWords } from "./discovery-fixtures";
import { committing, inserted } from "./identity-attempts";
import { ago, day, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

const path = "/guest/product-alert-intents";
const guestHeader = "x-discovery-anonymous-product-alert-id";
const intents = "discovery_anonymous_product_alert_intents";

const kept = (change: Row = {}) => ({
  sourcePath: `/items/wanted?from=${ownWords}`,
  marketSide: "listing",
  ...chosen(),
  thresholdAmount: "12.5",
  thresholdCurrencyCode: "usd",
  ...change,
});
let callers = 0;
/** What a guest keeps, each time from another address unless one is named: only so many may come from one. */
const keep = ({ at }: Bench, guest: string, body: unknown = kept(), headers: Readonly<Record<string, string>> = {}) =>
  at(path, "nobody", {
    method: "POST",
    headers: { [guestHeader]: guest, "x-forwarded-for": `198.51.100.${(callers += 1)}, 10.0.0.1`, ...headers },
    body,
  });
type Intent = Readonly<{ intent_id: string }>;
const claimOf = (intent: string) => `/account/product-alert-intents/${intent}/claim`;
const intentOf = (answers: Answers) => (side: Side) => answers[side].json<Intent>().intent_id;

export async function writers(bench: Bench) {
  await everyCaller(bench, "nothing", [["POST", path, 400]]);
  await everyCaller(bench, "accounts.view", [["POST", claimOf(id("pai", 999)), 400]]);
}

/** What a guest keeps until they have signed in. */
export async function guests(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, headers] of [
    ["no guest", {}],
    ["an empty guest", { [guestHeader]: "" }],
    ["a guest of another kind", { [guestHeader]: "guest_1" }],
    ["a guest in capitals", { [guestHeader]: "ANON_1" }],
    ["a guest without a name", { [guestHeader]: "anon_" }],
    ["a guest whose name is a space", { [guestHeader]: "anon_ 1" }],
  ] as const)
    await compare.same(`kept by ${name}`, 400, at(path, "nobody", { method: "POST", headers, body: kept() }));

  const nobody = "anon_is_refused";
  const before = await count(bench, intents);
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
    ["nothing", {}],
    ["no path", kept({ sourcePath: null })],
    ["a path of spaces", kept({ sourcePath: " \ufeff" })],
    ["a path that is no path", kept({ sourcePath: "items" })],
    ["a path to elsewhere", kept({ sourcePath: "//elsewhere.example" })],
    ["a path with a zero", kept({ sourcePath: "/a\u0000b" })],
    ...refusedAsks.map(([name, change]) => [name, kept(change)] as const),
  ] as const)
    await compare.same(`kept: ${name}`, 400, keep(bench, nobody, body));
  for (const [name, change] of [
    ["a path that is no text", { sourcePath: { toString: 1, valueOf: 1 } }],
    ...failingAsks,
  ] as const)
    await compare.same(`kept: ${name}`, 500, keep(bench, nobody, kept(change)));
  const stored = (await count(bench, intents)) - before;
  compare.note("what is refused", stored === 0 ? null : `stored ${stored}`);

  for (const [n, [name, change]] of goodAsks.entries()) {
    // The same guest, so what is asked for again is found again. The words a request has are not kept.
    const guest = `anon_${ownWords}_${n}`;
    const body = kept(change);
    const doors = n % 2 ? (["front", "back"] as const) : (["back", "front"] as const);
    const [first, again] = [
      await compare.same(`kept: ${name}`, 201, keep(bench, guest, body), { door: doors[0] }),
      await compare.same(`kept again: ${name}`, 201, keep(bench, guest, { ...body, sourcePath: " /later " }), {
        door: doors[1],
      }),
    ];
    for (const side of sides)
      compare.note(`kept again: ${name}`, intentOf(first)(side) === intentOf(again)(side) ? null : `is new on ${side}`);
  }
  await compare.same("kept by a name with odd letters", 201, keep(bench, " anon_\u00e9 \u00ff! "));
  await compare.same("kept by a member", 201, {
    ...keep(bench, "anon_member"),
    headers: { ...at("", "owner").headers, [guestHeader]: "anon_member", "x-real-ip": "198.51.100.255" },
  });
  await expiring(bench);
  await full(bench);
  await held(bench);
  await often(bench);
  await claimed(bench);
}

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[]) => {
  for (const side of sides) await databases.on(side, "discovery").query(sql, [...values]);
};

/** One that has waited too long is not found again, and is said to have. */
async function expiring(bench: Bench) {
  const { compare } = bench;
  const guest = "anon_waits";
  const first = intentOf(await compare.same("kept for a while", 201, keep(bench, guest)));
  await everywhere(bench, `UPDATE ${intents} SET expires_at = $1 WHERE anonymous_owner_id = $2`, [ago(minute), guest]);
  const next = intentOf(await compare.same("kept after a while", 201, keep(bench, guest)));
  for (const side of sides) compare.note("kept after a while", first(side) === next(side) ? "is the old one" : null);
  const expired = await count(bench, intents, `anonymous_owner_id = '${guest}' AND status = 'expired'`);
  compare.note("what waited too long", expired === 1 ? null : `${expired} are expired`);
}

/** Only so many may wait. */
async function full(bench: Bench) {
  const { compare } = bench;
  const guest = "anon_keeps_many";
  const one = (n: number) => keep(bench, guest, kept({ thresholdAmount: `${n}.00` }));
  for (let n = 1; n <= 20; n += 1) await compare.same(`number ${n}`, 201, one(n), { door: n % 2 ? "front" : "back" });
  await compare.same("one too many", 400, one(21));
  await compare.same("one too many, at the other host", 400, one(21), { door: "back" });
  await compare.same("one that is there", 201, one(20));
  await everywhere(
    bench,
    `UPDATE ${intents} SET expires_at = $1 WHERE anonymous_owner_id = $2 AND threshold_amount = 1`,
    [ago(day), guest],
  );
  await compare.same("one in the place of what waited too long", 201, one(21));
}

/** A save waits for the one before it, but not for long. */
async function held(bench: Bench) {
  const { compare, databases } = bench;
  const guest = "anon_waits_for_another";
  const clients = await Promise.all(sides.map((side) => databases.on(side, "discovery").connect()));
  try {
    for (const client of clients) {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `discovery.guest-product-alerts:${guest}`,
      ]);
    }
    await compare.same("kept while another save is not done", 500, keep(bench, guest));
    await compare.same("kept by another guest meanwhile", 201, keep(bench, "anon_waits_for_nobody"));
  } finally {
    for (const client of clients) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  await compare.same("kept once it is done", 201, keep(bench, guest));
}

/** One address may ask thirty times in ten minutes, however what it asks for is answered. */
async function often(bench: Bench) {
  const { compare } = bench;
  const from = (address: string) => ({ "x-forwarded-for": address });
  const busy = " 203.0.113.7 , 10.0.0.1";
  for (let n = 1; n <= 30; n += 1)
    await compare.same(`request ${n} of an address`, 400, keep(bench, `anon_busy_${n}`, "{", from(busy)));
  await compare.same("one request too many", 429, keep(bench, "anon_busy", kept(), from("203.0.113.7")));
  await compare.same("one more, of nothing", 429, keep(bench, "anon_busy", "null", from(busy)));
  await compare.same("one without a guest", 400, keep(bench, "", kept(), from(busy)));
  await compare.same("another address", 201, keep(bench, "anon_busy", kept(), from("203.0.113.8")));
}

const claiming = ({ at }: Bench, guest: string, intent: string, caller: CallerName = "owner") =>
  at(claimOf(intent), caller, { method: "POST", headers: { [guestHeader]: guest } });
type Claimed = Intent & Readonly<{ claimed_alert_id: string }>;
const ofAlert = (alert: string) => `stream_id = 'discovery.product-alert-${alert}'`;

/** What a guest kept is given to the account they sign in to, once. */
async function claimed(bench: Bench) {
  const { compare, at } = bench;
  const guest = "anon_signs_in";
  const claim =
    (answers: Answers, caller?: CallerName, as = guest) =>
    (side: Side) =>
      claiming(bench, as, intentOf(answers)(side), caller);
  const own = await compare.same("kept to claim", 201, keep(bench, guest));
  await compare.same("claimed by no guest", 400, (side) =>
    at(claimOf(intentOf(own)(side)), "owner", { method: "POST" }),
  );
  await compare.same("claimed by another guest", 400, claim(own, "owner", "anon_other"));
  await compare.same("claimed: no such wish", 400, claiming(bench, guest, "'--"));
  await compare.same("claimed: a wish with a zero", 400, claiming(bench, guest, "pai%00"), { relayed: true });

  const first = await compare.same("claimed", 200, claim(own));
  for (const door of ["back", "front"] as const) {
    const again = await compare.same(`claimed again by ${door}`, 200, claim(own), { door });
    for (const side of sides) {
      const [was, is] = [first, again].map((answers) => answers[side].json<Claimed>().claimed_alert_id);
      compare.note(`claimed again by ${door}`, is && is === was ? null : `is another alert on ${side}`);
    }
  }
  await compare.same("claimed by another", 400, claim(own, "stranger"));
  const next = await compare.same("kept once it is claimed", 201, keep(bench, guest));
  for (const side of sides)
    compare.note("kept once it is claimed", intentOf(next)(side) === intentOf(own)(side) ? "is the old one" : null);

  // What is refused is still the guest's.
  const shelve = (status: string) =>
    everywhere(bench, "UPDATE discovery_item_detail_pages SET status = $1 WHERE catalog_item_id = $2", [
      status,
      wanted.card,
    ]);
  await shelve("archived");
  await compare.same("claimed for what is no longer there", 400, claim(next));
  await compare.same("claimed again for what is no longer there", 200, claim(own));
  await shelve("active");
  await compare.same("claimed for what is there again", 200, claim(next), { door: "back" });

  for (const [n, [name, change]] of goodAsks.entries()) {
    const as = `anon_claims_${n}`;
    const wish = await compare.same(`kept to claim: ${name}`, 201, keep(bench, as, kept(change)));
    const door = n % 2 ? "front" : "back";
    await compare.same(`claimed: ${name}`, 200, claim(wish, "viewer", as), { door });
  }

  const late = await compare.same("kept too long", 201, keep(bench, "anon_is_late"));
  await everywhere(bench, `UPDATE ${intents} SET expires_at = $1 WHERE anonymous_owner_id = $2`, [
    ago(minute),
    "anon_is_late",
  ]);
  await compare.same("claimed too late", 400, claim(late, "owner", "anon_is_late"));
}

/** The host dies before a wish is given to the account, before its alert is set, or as it is. */
async function claimedAgain(bench: Bench) {
  const { compare } = bench;
  const set = "discovery.product-alert.created";
  const claims = { table: intents, on: `BEFORE UPDATE ON ${intents}`, when: "NEW.status = 'claimed'" };
  for (const [n, [name, write, isStored]] of (
    [
      ["before it is claimed", claims, false],
      ["once it is claimed", inserted(set), false],
      ["as its alert is set", committing(set), true],
    ] as const satisfies readonly (readonly [string, Caught, boolean])[]
  ).entries()) {
    const guest = `anon_loses_${n}`;
    const wish = (await compare.alone(`kept, ${name}`, "native", keep(bench, guest), "front", 201)).json<Intent>();
    const all = await count(bench, "event_store_events");
    const ask = claiming(bench, guest, wish.intent_id);
    await strike(bench, "discovery", name, ask, write, isStored);
    for (const door of ["front", "back"] as const) {
      const { claimed_alert_id: alert } = (
        await compare.alone(`claimed again, ${name}`, "native", ask, door, 200)
      ).json<Claimed>();
      const found = await count(bench, "event_store_events", ofAlert(alert));
      compare.note(`claimed again, ${name}`, found === 1 ? null : `${found} events`);
    }
    const stored = (await count(bench, "event_store_events")) - all;
    compare.note(`claimed after all, ${name}`, stored === 1 ? null : `stored ${stored}`);
  }
}

const crowded = 12;

/** Guests at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const asks = Array.from({ length: crowded }, (_, n) =>
    keep(bench, `anon_crowd_${n % 3}`, kept({ ...bare, thresholdAmount: `${n + 1}` })),
  );
  const before = await count(bench, intents);
  const answers = await atOnce(bench, "guests at once", [201], asks);
  const ids = new Set(answers.map((answer) => answer.json<Intent>().intent_id)).size;
  compare.note("guests at once", ids === crowded ? null : `keep ${ids}`);
  const stored = (await count(bench, intents)) - before;
  compare.note("guests at once", stored === crowded ? null : `stored ${stored}`);

  // The saves of one guest wait for each other, whichever host takes them.
  const one = "anon_in_a_hurry";
  const waits = `anonymous_owner_id = '${one}' AND status = 'active'`;
  const same = await atOnce(
    bench,
    "one wish many times",
    [201],
    Array.from({ length: crowded }, () => keep(bench, one)),
  );
  const found = new Set(same.map((answer) => answer.json<Intent>().intent_id)).size;
  compare.note("one wish many times", found === 1 ? null : `is ${found}`);
  const many = await atOnce(
    bench,
    "one guest's wishes",
    [201, 400],
    Array.from({ length: 24 }, (_, n) => keep(bench, one, kept({ ...bare, thresholdAmount: `${n + 1}` }))),
  );
  const refused = many.filter(({ status }) => status === 400).length;
  compare.note("one guest's wishes", refused === 5 ? null : `are refused ${refused} times`);
  const waiting = await count(bench, intents, waits);
  compare.note("one guest's wishes", waiting === 20 ? null : `are ${waiting}`);

  const wish = same[0]!.json<Intent>().intent_id;
  const all = await count(bench, "event_store_events");
  const claims = await atOnce(
    bench,
    "one wish claimed many times",
    [200],
    Array.from({ length: crowded }, () => claiming(bench, one, wish)),
  );
  const alerts = new Set(claims.map((answer) => answer.json<Claimed>().claimed_alert_id)).size;
  compare.note("one wish claimed many times", alerts === 1 ? null : `is ${alerts} alerts`);
  const set = (await count(bench, "event_store_events")) - all;
  compare.note("one wish claimed many times", set === 1 ? null : `stored ${set}`);
}

/** The host dies before what a guest asks for is kept, or as it is, and the guest asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  for (const [name, write, isStored] of [
    ["before it is kept", { table: intents, on: `BEFORE INSERT ON ${intents}`, when: "true" }, false],
    [
      "as it is kept",
      {
        table: intents,
        on: `AFTER INSERT ON ${intents} DEFERRABLE INITIALLY DEFERRED`,
        when: "true",
        kind: "CONSTRAINT",
      },
      true,
    ],
  ] as const satisfies readonly (readonly [string, Caught, boolean])[]) {
    const guest = `anon_struck_${isStored}`;
    const of = `anonymous_owner_id = '${guest}'`;
    const holds = async (when: string, expected: number) => {
      const found = await count(bench, intents, of);
      compare.note(when, found === expected ? null : `${found} are kept, not ${expected}`);
    };
    const ask: Ask = keep(
      bench,
      guest,
      kept({ catalogItemId: wanted.card, accountId: accounts.owner, id: id("pai", 1) }),
    );
    await strike(bench, "discovery", name, ask, write, isStored);
    await holds(name, Number(isStored));
    for (const door of ["front", "back"] as const satisfies readonly Door[]) {
      await compare.alone(`${name}, again`, "native", ask, door, 201);
      await holds(`${name}, again`, 1);
    }
  }
  await claimedAgain(bench);
}
