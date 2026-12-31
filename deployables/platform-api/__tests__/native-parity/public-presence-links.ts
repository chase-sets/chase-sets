import { createHash } from "node:crypto";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { trap, until } from "./collections-failures";
import { type Answer, type Ask, type Door, readable } from "./compare";
import type { Side } from "./databases";
import { align, blocking, waiting } from "./identity-attempts";
import { type Row } from "./public-presence-fixtures";
import { operator, paths } from "./public-presence-reads";
import {
  atCommit,
  crowded,
  dies,
  early,
  inserted,
  stored,
  streamOf,
  visitor,
  written,
  type Event,
} from "./public-presence-signups";
import { everywhere, own, tables } from "./public-presence-stored";
import { ago, day, minute } from "./times";

const path = "/admin/waitlist/referral-link/provision";
const proof = "x-chase-sets-csrf";
const usual = { utm_source: "creator", utm_medium: "video", utm_campaign: "spring" };
const code = `wlr_${"aB3_-".repeat(6)}zz`;
const coded = (publicReferralCode = code): Event => [
  "referral-code.issued",
  { signupId: "wls_none", publicReferralCode, issuedAt: ago(day) },
];

const say = ({ at }: Bench, body: unknown, headers: Readonly<Record<string, string>> = { [proof]: "1" }) =>
  at(path, operator, { method: "POST", body, headers });
const asks = (bench: Bench, signupId: string, tuple: Row = {}) =>
  say(bench, { signupId, tuple: { ...usual, ...tuple } });

type Receipt = Readonly<{ payload: Row & Readonly<{ provisioningId: string }>; receiptSha256: string }>;
const inOrder = (value: unknown): unknown =>
  value !== null && typeof value === "object"
    ? Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => (left < right ? -1 : 1))
          .map(([key, one]) => [key, inOrder(one)]),
      )
    : value;
/** Each side makes an id by chance, which its receipt is of too. */
const minted = {
  told: ({ text }: Answer) => readable(text.replace(/"wlp_[\w-]{22}"/u, '"wlp_one"')),
  hashOf: (answer: Answer) =>
    answer.status === 200
      ? createHash("sha256")
          .update(JSON.stringify(inOrder(answer.json<Receipt>().payload)))
          .digest("hex")
      : null,
};

/** A link is made once for all that is said of it, and told again by either host as it was. */
export async function links(bench: Bench) {
  const { compare } = bench;
  const one = await early(bench, {}, [coded()]);
  const makes = async (name: string, ask: Ask, more: number, door: Door = "front") => {
    const before = await stored(bench);
    const answers = await compare.same(name, 200, ask, { door, ...minted });
    const now = (await stored(bench)) - before;
    compare.note(name, now === more ? null : `stored ${now}`);
    return answers;
  };
  for (const [n, [name, tuple]] of (
    [
      ["one place", {}],
      ["another campaign", { utm_campaign: "autumn" }],
      ["blanks around it", { utm_medium: "\n a 100%+ b.c_d-e \ufeff" }],
      ["the longest words", { utm_medium: "m".repeat(120), utm_campaign: `9${" ".repeat(118)}9` }],
    ] as const
  ).entries()) {
    const doors = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const first = await makes(`a link for ${name}, ${doors[0]}`, asks(bench, one, tuple), 1, doors[0]);
    for (const door of [doors[1], doors[0]]) {
      const again = await makes(`a link for ${name} again, ${door}`, asks(bench, one, tuple), 0, door);
      for (const side of ["typescript", "native"] as const)
        compare.note(`a link for ${name} again, ${side}`, again[side].text === first[side].text ? null : "is another");
    }
  }
  const { utm_medium: _, ...before } = usual;
  await makes(
    "the first in another order",
    say(bench, { tuple: { utm_medium: "video", ...before }, signupId: one }),
    0,
  );
  await bench.sync();
  await compare.same("whoever has links", 200, bench.at(`${paths.list}?search=${one}`, operator));
}

/** Whoever may not have a link made, and what no link is made of, is told in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const one = await early(bench, {}, [coded()]);
  const short = [["referral-link.provisioned", { ...digests(one, usual), provisioningId: "wlp_1" }]] as const;
  const others = {
    "who has no code": await early(bench),
    "whose code is none": await early(bench, {}, [coded("wlr_short")]),
    "whose link nobody could have been given": await early(bench, {}, [coded(), ...short]),
    "with an odd history": await early(bench, {}, [coded(), ["signup.parked", {}]]),
    "who is not there": "wls_nobody",
    "that is none": "wls_A",
  };
  const before = await stored(bench);
  for (const [who, id] of Object.entries(others))
    await compare.same(`a link for somebody ${who}`, 400, asks(bench, id));
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["a list", "[]"],
    ["null", "null"],
    ["a text", '"a"'],
    ["no parts", {}],
    ["no tuple", { signupId: one }],
    ["a tuple that is a list", { signupId: one, tuple: [] }],
    ["more than was asked for", { signupId: one, tuple: usual, more: 1 }],
    ["one word more", { signupId: one, tuple: { ...usual, utm_term: "a" } }],
    ["one word less", { signupId: one, tuple: { utm_source: "creator", utm_medium: "a" } }],
    ["an id that is a list", { signupId: [one], tuple: usual }],
    [
      "half a character",
      `{"signupId":"${one}","tuple":{"utm_source":"creator","utm_medium":"a","utm_campaign":"\\ud800"}}`,
    ],
  ] as const)
    await compare.same(`a link of ${name}`, 400, say(bench, body));
  for (const [name, tuple] of [
    ["another source", { utm_source: "Creator" }],
    ["a medium that is a number", { utm_medium: 1 }],
    ["an empty medium", { utm_medium: " " }],
    ["a medium too long", { utm_medium: "m".repeat(121) }],
    ["a campaign that begins with a dash", { utm_campaign: "-a" }],
    ["a campaign with a line", { utm_campaign: "a\nb" }],
    ["a campaign in other letters", { utm_campaign: "\u00e9" }],
    ["a campaign that adds a part", { utm_campaign: "a&ref=b" }],
  ] as const)
    await compare.same(`a link with ${name}`, 400, asks(bench, one, tuple));
  // Only a page of our own shows that it asks, and that is looked at before what it says.
  for (const [name, headers] of [
    ["no proof", {}],
    ["another proof", { [proof]: "true" }],
    ["its proof twice", { [proof]: "1, 1" }],
  ] as const)
    for (const body of ["{", { signupId: one, tuple: usual }])
      await compare.same(`a link with ${name}`, 403, say(bench, body, headers));
  await everyCaller(bench, "public-presence.view", [["POST", path, 403]]);
  compare.note("links that were refused", (await stored(bench)) === before ? null : "were stored");
  await bench.sync();
  // No wave could let that one in.
  await everywhere(bench, `DELETE FROM ${tables.signups} WHERE signup_id = $1`, [others["with an odd history"]]);
}

/** The digests of a link as an event has them. */
function digests(signupId: string, tuple: typeof usual) {
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const query = new URLSearchParams({ ref: code, ...tuple });
  return {
    signupId,
    tupleSha256: digest(JSON.stringify(inOrder(tuple))),
    referralLinkSha256: digest(`https://chasesets.com/?${query}`),
    performedByUserId: "usr_public_presence",
    issuedAt: ago(minute),
  };
}

/** Somebody else changes the signup, the database refuses, or the host dies, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const held = await early(bench, {}, [coded()]);
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, own) }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(held),
        expectedVersion: 2,
        context: visitor,
        events: written([
          ["signup.admitted", { signupId: held, waveNumber: 1, invitationId: "wvi_1", admittedAt: ago(minute) }],
        ]),
      },
    ]);
  const before = await stored(bench);
  await blocking(
    bench,
    beside,
    async (release) => {
      const answer = compare.same("a link beside somebody else", 200, asks(bench, held), minted);
      await waiting(bench, own);
      await release();
      await answer;
    },
    own,
  );
  compare.note("a link beside somebody else", (await stored(bench)) === before + 2 ? null : "is not stored once");
  await align(bench, own);

  const [typescript, native] = [databases.on("typescript", own), databases.on("native", own)];
  for (const [name, write, isStored] of [
    ["the event", inserted, false],
    ["the commit", atCommit, true],
  ] as const) {
    const one = await early(bench, {}, [coded()]);
    const start = await stored(bench);
    const ask = asks(bench, one);
    const undo = [await trap(native, !isStored, write(one))];
    if (!isStored) undo.push(await trap(typescript, true, write(one)));
    await compare.alone(`a link on the other side at ${name}`, "typescript", ask, "front", isStored ? 200 : 400);
    await dies(bench, name, ask);
    await bench.restart();
    if (!isStored) await compare.alone(`a link refused by the database at ${name}`, "native", ask, "front", 400);
    for (const drop of undo) await drop();
    await align(bench, own);
    for (const door of ["front", "back"] as const)
      await compare.same(`a link after a death at ${name}, ${door}`, 200, ask, { door, ...minted });
    await until("the link", async () => (await stored(bench)) === start + 1);
  }
  await bench.sync();
}

/** Many at once are given one link where they ask for the same, and none is made twice. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const one = await early(bench, {}, [coded()]);
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));
  const same = await atOnce(
    bench,
    "one link many times",
    [200],
    many(() => asks(bench, one)),
  );
  compare.note("one link many times", new Set(same.map(({ text }) => text)).size === 1 ? null : "is more than one");
  // Whoever is overtaken eight times is refused.
  const each = many((n) => asks(bench, one, { utm_campaign: `at-${n % 6}` }));
  await atOnce(bench, "many links at once", [200, 400], each);
  const { rows } = await databases.on("native", own).query<{ made: string; twice: string }>(
    `SELECT count(*)::text AS made, (count(*) - count(DISTINCT payload->>'referralLinkSha256'))::text AS twice
      FROM event_store_events WHERE stream_id = $1 AND event_type = '${own}.waitlist-referral-link.provisioned'`,
    [streamOf(one)],
  );
  const { made, twice } = rows[0]!;
  compare.note("many links at once", Number(made) > 1 && twice === "0" ? null : JSON.stringify(rows[0]));
}
