import { request as httpRequest } from "node:http";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { readable, send, type Answer, type Ask, type AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { theirWords } from "./platform-operations-fixtures";
import { operator, paths } from "./platform-operations-reads";
import { ago, day, hour } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Data = Readonly<Record<string, JsonValue>>;
type Event = readonly [kind: string, data?: Data];
type Door = "front" | "back";

const context = "platform-operations";
export const align = (bench: Bench, of: PlatformApiContextName = context) => held.align(bench, of);
export const stored = (bench: Bench, of: PlatformApiContextName = context) => held.events(bench, "native", of);
/** The context a change is made in, and the status of one that is made. */
type Made = Readonly<{ of?: PlatformApiContextName; status?: number }>;

const one = (feedback: string, step: string) => `${paths.feedback}/${feedback}/${step}`;
const dismissal = `${paths.feedback}/dismiss`;
const all = (step: string) => `${paths.feedback}/bulk/${step}`;
const post = ({ at }: Bench, path: string, body?: unknown, caller: CallerName = operator) =>
  at(path, caller, { method: "POST", ...(body === undefined ? {} : { body }) });
const say = (bench: Bench, body: unknown) => post(bench, paths.feedback, body, "owner");
const putOff = (bench: Bench, body: unknown) => post(bench, dismissal, body, "owner");

/** Of a thing of its own, so that nobody has spoken of it yet. */
const about = (thing: string) => ({ workflow: "offer-accept", relatedEntities: [{ type: "offer", id: thing }] });
const good = { rating: 4, topic: "other", sourceRoutePath: "/", ...about("off_new") };
/** A value without a text, which the TypeScript API fails at. */
const odd = { toString: 1 };

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** How much was said here. Each has a number of its own. */
let made = 500;
const next = () => id("pfb", (made += 1));

const reviewed: Event = ["reviewed", { reviewedByUserId: id("usr", 9), reviewedAt: ago(2 * hour) }];
const archived: Event = ["archived", { archivedByUserId: id("usr", 9), archivedAt: ago(hour) }];
const note: Event = [
  "operator-note-recorded",
  { noteId: "pfn_1", body: theirWords, recordedByUserId: id("usr", 9), recordedAt: ago(hour) },
];
const submitted = (feedback: string): Event => [
  "submitted",
  {
    userId: id("usr", 1),
    accountId: accounts.owner,
    rating: 2,
    topic: "other",
    comment: theirWords,
    followUpConsent: true,
    workflow: "offer-accept",
    sourceRoutePath: "/",
    relatedEntities: [{ type: "feedback", id: feedback }],
    relatedEntityKey: `feedback:${feedback}`,
    submittedAt: ago(day),
  },
];

/** Stores events of one feedback on both sides. */
async function tell({ databases }: Bench, feedback: string, events: readonly Event[], expectedVersion = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: `platform-operations.platform-feedback-${feedback}`,
      expectedVersion: expectedVersion || "no_stream",
      context: audit,
      events: events.map(([kind, data]) => ({
        eventType: `experience.platform-feedback.${kind}`,
        payload: { feedbackId: feedback, ...data },
      })),
    });
}

/** A feedback of its own with these events after the one that says it, which its page has by now. */
async function begun(bench: Bench, ...events: readonly Event[]) {
  const feedback = next();
  await tell(bench, feedback, [submitted(feedback), ...events]);
  await bench.sync();
  return feedback;
}

/** The TypeScript API fails at it, and the native host refuses it. */
async function each({ compare }: Bench, name: string, ask: Ask) {
  await compare.alone(name, "typescript", ask, "front", 500);
  const { text } = await compare.alone(name, "native", ask, "front", 400);
  const { error } = JSON.parse(text) as Readonly<{ error?: Readonly<{ code?: string }> }>;
  compare.note(name, error?.code === "validation_failed" ? null : `is refused as ${error?.code}`);
}

/** What cannot be said or done stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const [fresh, over] = [await begun(bench), await begun(bench, archived)];
  const before = await stored(bench);
  for (const [name, change] of [
    ["no rating", { rating: undefined }],
    ["a rating of null", { rating: null }],
    ["a rating of 6", { rating: 6 }],
    ["a rating between two", { rating: 4.5 }],
    ["a rating in words", { rating: "four" }],
    ["a rating without end", { rating: "Infinity" }],
    ["two ratings", { rating: [1, 2] }],
    ["no topic", { topic: undefined }],
    ["a topic nobody knows", { topic: "Other" }],
    ["a topic that is a list", { topic: ["other", "other"] }],
    ["a comment that is too long", { comment: "🐉".repeat(501) }],
  ] as const)
    await compare.same(`feedback with ${name}`, 400, say(bench, { ...good, ...change }));
  for (const [kind, ask] of [
    ["feedback", say],
    ["not now", putOff],
  ] as const) {
    for (const [name, change] of [
      ["no workflow", { workflow: null }],
      ["a workflow nobody knows", { workflow: "offer" }],
      ["no path", { sourceRoutePath: undefined }],
      ["a path of spaces", { sourceRoutePath: " \t\u00a0\ufeff" }],
    ] as const)
      await compare.same(`${kind} with ${name}`, 400, ask(bench, { ...good, ...change }));
    for (const [name, change] of [
      ["an account", { accountId: accounts.stranger }],
      ["their own account", { account_id: accounts.owner }],
      ["an empty user", { userId: "" }],
      ["an invitation, and nothing that is right", { invitationId: 0, topic: "x", workflow: "x" }],
      ["somebody they speak for", { onBehalfOf: false }],
    ] as const)
      await compare.same(`${kind} with ${name}`, 403, ask(bench, { ...good, ...change }));
    for (const body of [[], '"x"', "null", 7, true, {}])
      await compare.same(`${kind} that is ${JSON.stringify(body)}`, 400, ask(bench, body));
    for (const [name, change] of [
      ["a workflow without a text", { workflow: odd }],
      ["a path without a text", { sourceRoutePath: odd }],
      ["a thing without a text", { relatedEntities: [{ type: odd, id: "1" }] }],
      ["a zero in its path", { sourceRoutePath: "/\0" }],
      ["a zero in its thing", { relatedEntities: [{ type: "offer", id: "\0" }] }],
    ] as const)
      await each(bench, `${kind} with ${name}`, ask(bench, { ...good, ...change }));
    for (const body of ["", "{", '{"rating":}'])
      await each(bench, `${kind} that is no JSON: ${body}`, ask(bench, body));
  }
  await each(bench, "feedback with a rating without a number", say(bench, { ...good, rating: odd }));
  await each(bench, "feedback with a zero in it", say(bench, { ...good, comment: "a\0" }));

  // The page has it, and nothing was ever said.
  const unsaid = id("pfb", 1);
  for (const step of ["review", "archive", "notes"]) {
    for (const [name, which] of [
      ["one nobody knows", id("pfb", 999)],
      ["one with space around it", `%20${fresh}%20`],
      ["one in capitals", fresh.toUpperCase()],
      ["one that was never said", unsaid],
      ["a dragon", "%F0%9F%90%89"],
    ] as const)
      await compare.same(`${step} of ${name}`, 400, post(bench, one(which, step), { body: "One." }));
    // The native host leaves a path with a zero to the TypeScript API.
    await compare.same(`${step} of a zero`, 500, post(bench, one("pfb%00", step), {}), { relayed: true });
  }
  await compare.same("a review of what was put away", 400, post(bench, one(over, "review"), {}));
  for (const [name, body] of [
    ["nothing", undefined],
    ["no JSON", "{"],
    ["no body", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["spaces", { body: " \n " }],
    ["too much", { body: "a".repeat(2_001) }],
  ] as const)
    await compare.same(`a note of ${name}`, 400, post(bench, one(fresh, "notes"), body));
  for (const [name, body] of [
    ["null", "null"],
    ["a value without a text", { body: odd }],
    ["a zero", { body: "a\0" }],
  ] as const)
    await each(bench, `a note of ${name}`, post(bench, one(fresh, "notes"), body));

  for (const step of ["review", "archive"]) {
    for (const [name, body] of [
      ["nothing", undefined],
      ["no JSON", "{"],
      ["null", "null"],
      ["none", { feedbackIds: [] }],
      ["one that is no list", { feedbackIds: fresh }],
      ["spaces", { feedbackIds: ["", " "] }],
      ["what was put away", { feedbackIds: [over, ` ${over} `] }],
    ] as const)
      await compare.same(`${step} of many: ${name}`, 200, post(bench, all(step), body));
    for (const [name, feedbackIds] of [
      ["one nobody knows", [id("pfb", 999), fresh]],
      ["null", [null, fresh]],
      ["a number", [7]],
    ] as const)
      await compare.same(`${step} of many: ${name}`, 400, post(bench, all(step), { feedbackIds }));
    await each(bench, `${step} of many without a text`, post(bench, all(step), { feedbackIds: [fresh, odd] }));
    await each(bench, `${step} of a zero`, post(bench, all(step), { feedbackIds: ["\0", fresh] }));
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Who may say something, and who may do something with it. */
export async function writers(bench: Bench) {
  const none = id("pfb", 999);
  await everyCaller(bench, "a caller", [
    ["POST", paths.feedback, 400],
    ["POST", dismissal, 400],
  ]);
  await everyCaller(bench, "platform-feedback.manage", [
    ["POST", one(none, "review"), 400],
    ["POST", one(none, "archive"), 400],
    ["POST", one(none, "notes"), 400],
    ["POST", all("review"), 200],
    ["POST", all("archive"), 200],
  ]);
}

/** Until when nobody is asked is a week from now, on each side. */
const week = ({ text }: Answer) => readable(text.replace(/(?<="snoozedUntil":")[^"]+/u, "next week"));

/** One host does something with what came to the other, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, at, databases } = bench;
  const told = (name: string, { native }: Readonly<{ native: Answer }>, right: Line) => {
    const is = native.json<Line>();
    for (const [part, value] of Object.entries(right))
      expected(bench, `${name}: ${part}`, native, () => is[part], value);
  };
  for (const [n, body] of [
    { rating: 5, comment: theirWords, followUpConsent: true, ...about("off_9") },
    { rating: "3", comment: 7, followUpConsent: "no", ...about(" off_8 "), topic: " pricing-fees " },
    { rating: [2], comment: " ", followUpConsent: 0, workflow: " listing-publish ", relatedEntities: "none" },
    {
      rating: true,
      comment: "🐉".repeat(500),
      relatedEntities: [null, 7, { type: "offer" }, { type: 1, id: [true] }, { type: "offer", id: "off_7" }],
      workflow: "inventory-create",
      more: "\u0000",
    },
  ].entries()) {
    const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
    const ask = say(bench, { topic: "other", sourceRoutePath: ` /offers/${n} `, ...body });
    const said = await compare.same(`feedback ${n}, ${here}`, 201, ask, { door: here });
    if (said.typescript.status !== 201 || said.native.status !== 201) continue;
    const feedback = (side: Side) => said[side].json<{ id: string }>().id;
    const step = (name: string, more?: unknown) => (side: Side) => post(bench, one(feedback(side), name), more);
    // The page does not have it yet, so there is nothing to do with it.
    await compare.same(`a review of feedback ${n} before its page`, 400, step("review"), { door: there });
    // Of one thing an account speaks once, and both hosts know by its id that it has.
    const things = body.relatedEntities !== "none";
    const same = feedback("typescript") === feedback("native");
    compare.note(`the id of feedback ${n}`, same === things ? null : `is ${same ? "" : "not "}the same on both sides`);
    for (const door of things ? ([there, here] as const) : [])
      await compare.same(`feedback ${n} again before its page, ${door}`, 400, ask, { door });
    await bench.sync();
    for (const door of [there, here]) await compare.same(`feedback ${n} again, ${door}`, 400, ask, { door });
    const read = (side: Side) => at(`${paths.feedback}/${feedback(side)}`, operator);
    await compare.same(`the page of feedback ${n}`, 200, read);

    const words = { body: ` ${theirWords} ${n} ` };
    const noted = await compare.same(`a note on feedback ${n}, ${there}`, 200, step("notes", words), { door: there });
    told(`a note on feedback ${n}`, noted, { version: 2 });
    for (const [name, door, version] of [
      ["review", here, 3],
      ["review", there, 3],
      ["archive", there, 4],
      ["archive", here, 4],
    ] as const) {
      const answer = await compare.same(`${name} of feedback ${n}, ${door}`, 200, step(name, "{"), { door });
      told(`${name} of feedback ${n}, ${door}`, answer, {
        version,
        status: `${name}${name === "review" ? "ed" : "d"}`,
      });
    }
    await compare.same(`a review of feedback ${n} that was put away`, 400, step("review"), { door: here });
    await compare.same(`one more note on feedback ${n}`, 200, step("notes", { body: 7 }), { door: here });
    await bench.sync();
    // Whoever reads what was just changed waits for it.
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
    const later = (more: number) => (side: Side) =>
      after(bench, `${paths.feedback}/${feedback(side)}`, { [context]: position + more }, operator);
    told(`feedback ${n} at last`, await compare.same(`feedback ${n} at last`, 200, later(0)), { status: "archived" });
    await compare.same(`feedback ${n} before what comes next`, 503, later(1));
  }

  for (const [n, body] of [
    { workflow: " checkout-payment " },
    { ...about("off_1/é🐉 _-"), comment: 7 },
    { workflow: "inventory-adjust", relatedEntities: [{ type: "offer", id: " " }, { type: " a:b ", id: 1.5 }, {}] },
  ].entries()) {
    const ask = putOff(bench, { sourceRoutePath: `/${n}`, ...body });
    for (const [index, door] of (n % 2 ? (["back", "front"] as const) : (["front", "back"] as const)).entries()) {
      const name = `not now ${n}, ${door}`;
      const answer = await compare.same(name, 200, ask, { door, told: week });
      told(name, answer, { version: index + 1 });
      const until = Date.parse(answer.native.json<{ snoozedUntil: string }>().snoozedUntil);
      const off = Math.abs(until - Date.now() - 7 * day);
      compare.note(name, off < 20_000 ? null : `is put off by ${off} ms more or less than a week`);
    }
  }
  await bench.sync();
  const { native } = await compare.same(
    "whether to ask after it was put off",
    200,
    at(`${paths.prompt}?workflow=checkout-payment`, "owner"),
  );
  expected(bench, "whether to ask after it was put off", native, () => native.json<Line>().reason, "snoozed");
}

/** Many at a time, some of which are done already, and some of which cannot be done. */
export async function bulk(bench: Bench) {
  const { compare } = bench;
  for (const [n, step] of (["review", "archive"] as const).entries())
    for (const door of ["front", "back"] as const) {
      const feedbackIds = [
        await begun(bench),
        await begun(bench, reviewed, note),
        await begun(bench, reviewed, archived),
        await begun(bench, note),
      ];
      const twice = [` ${feedbackIds[3]} `, ...feedbackIds, "", feedbackIds[0]];
      const name = `${step} of many, ${door}`;
      const { native } = await compare.same(name, 200, post(bench, all(step), { feedbackIds: twice }), { door });
      const told = () => {
        const { action, updated, skipped, items } = native.json<Line & { items: readonly { id: string }[] }>();
        return [action, updated, skipped, items.map((item) => item.id)];
      };
      const [first, second, , last] = feedbackIds;
      const done = n ? ["archived", 3, 1, [last, first, second]] : ["reviewed", 2, 2, [last, first]];
      expected(bench, name, native, told, done);
      await bench.sync();
      await compare.same(`${name} again`, 200, post(bench, all(step), { feedbackIds: twice }), { door });

      // Where one of them is not there, nothing is done with the others.
      const [ready, left] = [await begun(bench), await begun(bench)];
      const before = await stored(bench);
      const some = post(bench, all(step), { feedbackIds: [ready, id("pfb", 999), left] });
      await compare.same(`${name}, one of them unknown`, 400, some, { door });
      compare.note(`${name}, one of them unknown`, (await stored(bench)) === before ? null : "stored something");
    }
  // Its page does not say yet that it was put away.
  const ready = await begun(bench);
  await tell(bench, ready, [archived], 1);
  const late = await compare.same(
    "a review of many behind a page",
    200,
    post(bench, all("review"), { feedbackIds: [ready] }),
  );
  expected(bench, "a review of many behind a page", late.native, () => late.native.json<Line>().skipped, 1);
  await compare.same("many put away behind a page", 200, post(bench, all("archive"), { feedbackIds: [ready] }));
  await bench.sync();
}

/** Histories nobody writes. The TypeScript API refuses them like something a caller got wrong. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  const strange = await begun(bench);
  await tell(bench, strange, [["parked"]], 1);
  for (const step of ["review", "archive", "notes"]) {
    const ask = post(bench, one(strange, step), { body: "One." });
    await compare.alone(`${step} of a history nobody writes`, "typescript", ask, "front", 400);
    await compare.alone(`${step} of a history nobody writes`, "native", ask, "front", 500);
  }
  await bench.sync();
}

/** Somebody else has what a change needs, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const feedback = await begun(bench);
  const streamId = `platform-operations.platform-feedback-${feedback}`;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId,
        expectedVersion: 1,
        context: audit,
        events: [
          { eventType: `experience.platform-feedback.${note[0]}`, payload: { feedbackId: feedback, ...note[1] } },
        ],
      },
    ]);
  for (const [name, hold, status] of [
    ["behind somebody else's note", beside, 409],
    ["that waits for a moment", row, 200],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`a review ${name}`, status, post(bench, one(feedback, "review")));
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  }
  await bench.sync();
}

/** The host dies while an event of this kind is stored, or when all is, and then nothing or everything is there. */
export const deaths = (kind: string) => {
  const event: Caught = {
    table: "event_store_events",
    on: "BEFORE INSERT ON event_store_events",
    when: `NEW.event_type = '${kind}'`,
  };
  const on = "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED";
  const commit: Caught = { ...event, kind: "CONSTRAINT", on };
  return [
    ["the event", event, false],
    ["the commit", commit, true],
  ] as const;
};

/** One of them, for a change that the other side answers `refused` when its database fails. */
export async function dies(
  bench: Bench,
  [name, write, isStored]: ReturnType<typeof deaths>[number],
  ask: AskOf,
  refused: number,
  { of = context, status = 200 }: Made = {},
) {
  const { compare, databases } = bench;
  const by = (side: Side) => (typeof ask === "function" ? ask(side) : ask);
  const native = databases.on("native", of);
  const undo = [await trap(native, !isStored, write)];
  if (!isStored) undo.push(await trap(databases.on("typescript", of), true, write));
  await compare.alone(
    `the other side at ${name}`,
    "typescript",
    by("typescript"),
    "front",
    isStored ? status : refused,
  );
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, by("native")).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    compare.note(`the caller of the host that died at ${name}`, await answer);
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
  for (const drop of undo) await drop();
  await bench.restart();
  await align(bench, of);
}

/** The caller leaves while the change is stored, which stores this many events all the same. */
export async function leaves(
  bench: Bench,
  write: Caught,
  ask: Ask,
  events: number,
  { of = context, status = 200 }: Made = {},
) {
  const { compare, databases } = bench;
  const native = databases.on("native", of);
  const before = await stored(bench, of);
  const undo = await trap(native, false, write);
  await holding(native, async (caught) => {
    const { method = "POST", path, headers, body } = ask;
    const text = body === undefined ? "" : JSON.stringify(body);
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method,
      path,
      headers: {
        ...headers,
        host: publicHost,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      },
    });
    left.on("error", () => {});
    left.end(text);
    await caught();
    left.destroy();
    // Long enough for the host to see it.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await until("the change of a caller who left", async () => (await stored(bench, of)) === before + events);
  await undo();
  await compare.alone("the same change on the other side", "typescript", ask, "front", status);
}

/** The host dies before or while a change is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const again = async (name: string, ask: Ask) => {
    const before = await stored(bench);
    for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, ask, { door });
    compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
  };
  const kinds = deaths("experience.platform-feedback.archived");
  for (const death of kinds) {
    const [name, , isStored] = death;
    const ask = post(bench, one(await begun(bench), "archive"));
    await dies(bench, death, ask, 500);
    if (!isStored) await compare.same(`put away after a death at ${name}`, 200, ask);
    await again(`and once more after a death at ${name}`, ask);
  }

  const ask = post(bench, one(await begun(bench), "archive"));
  await leaves(bench, kinds[0][1], ask, 1);
  await again("the change of a caller who left, again", ask);
  await bench.sync();
}

export const crowded = 12;
export const times = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));

/** All of it at once, half at either host. The first of the statuses is that of one who did something. */
export async function crowd(
  bench: Bench,
  name: string,
  allowed: readonly number[],
  asks: readonly Ask[],
  events: (done: number) => number,
  of: PlatformApiContextName = context,
) {
  const before = await stored(bench, of);
  const answers = await atOnce(bench, name, allowed, asks);
  const done = answers.filter(({ status }) => status === allowed[0]).length;
  const more = (await stored(bench, of)) - before;
  bench.compare.note(name, done > 0 && more === events(done) ? null : `${done} answers and ${more} events`);
  return answers;
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    const [feedback, ...others] = [await begun(bench), await begun(bench), await begun(bench), await begun(bench)];
    for (const step of ["review", "archive"]) {
      const ask = post(bench, one(feedback!, step));
      await crowd(
        bench,
        `${step} of one many times`,
        [200, 409],
        times(() => ask),
        () => 1,
      );
    }
    const noted = times((n) => post(bench, one(feedback!, "notes"), { body: `${n}` }));
    await crowd(bench, "many notes on one", [200, 409], noted, (done) => done);
    const together = post(bench, all("archive"), { feedbackIds: others });
    await crowd(
      bench,
      "the same many put away many times",
      [200, 409],
      times(() => together),
      () => others.length,
    );
    const said = times((n) => say(bench, { ...good, ...about(`off_${round}_${n}`) }));
    await crowd(bench, "many who say something", [201], said, () => crowded);
    const once = say(bench, { ...good, ...about(`off_once_${round}`) });
    const told = await crowd(
      bench,
      "one thing said many times",
      [201, 400],
      times(() => once),
      () => 1,
    );
    const taken = told.filter(({ status }) => status === 201).length;
    bench.compare.note("one thing said many times", taken === 1 ? null : `is taken ${taken} times`);
    await bench.sync();
  }
  await gaps(bench);
}

/** Every stream has all its events, and its head says so, but for those that were seeded with a gap. */
export async function gaps({ compare, databases }: Bench, of: PlatformApiContextName = context, seeded = 0) {
  const { rows } = await databases.on("native", of).query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  compare.note("gaps in a stream", rows[0]!.count === `${seeded}` ? null : rows[0]!.count);
}
