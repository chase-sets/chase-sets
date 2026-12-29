import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask } from "./compare";
import { caseId, cases, invitation, owners } from "./customer-feedback-fixtures";
import { operator, toWatch, watched } from "./customer-feedback-reads";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day, hour } from "./times";

type Told = Readonly<{
  status: string;
  priority: string;
  ownerId: string | null;
  followUpStatus: string;
  followUpDeliveryStatus: string;
}>;
type Data = Readonly<Record<string, JsonValue>>;
type Event = readonly [kind: string, data?: Data];

const context = "customer-feedback";
const align = (bench: Bench) => held.align(bench, context);
const stored = (bench: Bench) => held.events(bench, "native", context);

const followUp = (one: string) => `/cases/${one}/follow-up`;
const reopen = (one: string) => `/cases/${one}/reopen`;
const version = "feedback-follow-up-v1";
const good = { consentVersion: version };
const post = ({ at }: Bench, path: string, body?: unknown) => at(path, operator, { method: "POST", body });

const consent = {
  status: "granted",
  version,
  statement: "Chase Sets may contact me about this feedback response.",
  subjectAccountId: accounts.owner,
  purpose: "case-specific-follow-up",
  applicability: "this-response-only",
  grantedAt: ago(3 * day),
  withdrawnAt: null,
} as const;
const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: owners.one, forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** How many cases were made here. Each has a number of its own. */
let made = 400;

/** What each event of a case says besides its name, where it has to say something. */
const triaged: Event = ["triaged"];
const closed: Event = ["closed"];
const found = (disposition: string): Event => ["disposition-set", { disposition, duplicateOfCaseId: null }];
const asked: Event = [
  "follow-up-requested",
  { consentVersion: version, recipientAccountId: accounts.owner, channel: "email", templateVersion: 1 },
];
const delivered = (outcome: string): Event => [
  "follow-up-delivery-outcome-recorded",
  { deliveryReference: null, outcome, channel: null, templateVersion: null },
];
const opening = (n: number, more: Data = {}): Event => [
  "opened",
  {
    sourceResponse: {
      invitationId: invitation(n),
      subjectAccountId: accounts.owner,
      surveyVersion: { surveyKind: "transactional-csat", surveyVersion: "csat.v1", questionVersion: "csat.q.v1" },
      rating: 2,
      submissionIdempotencyKey: `submission-${n}`,
      submittedAt: ago(3 * day),
    },
    openReason: "low-score",
    priority: "high",
    consent,
    ...more,
  },
];

const streamOf = (n: number) =>
  `customer-feedback.feedback-case-${createHash("sha256").update(invitation(n)).digest("hex")}`;

/** Stores events of case `n` on both sides. */
async function tell({ databases }: Bench, n: number, events: readonly Event[], expectedVersion = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: streamOf(n),
      expectedVersion: expectedVersion || "no_stream",
      context: audit,
      events: events.map(([kind, data], index) => ({
        eventType: `customer-feedback.${kind.includes(".") ? kind : `case.${kind}`}`,
        payload: {
          eventSchemaVersion: 1,
          caseId: caseId(n),
          ...data,
          actorId: owners.one,
          actedAt: ago(2 * day - (expectedVersion + index) * hour),
        },
      })),
    });
}

/** A case of its own with these events after the one that opens it, which its page has by now. */
async function begun(bench: Bench, events: readonly Event[], more: Data = {}) {
  made += 1;
  await tell(bench, made, [opening(made, more), ...events]);
  await bench.sync();
  return made;
}

/** Looks at what the native side says of a refusal. */
async function refused(bench: Bench, name: string, status: number, ask: Ask, code: string) {
  const { native } = await bench.compare.same(name, status, ask);
  const { error } = native.json<{ error: Readonly<{ code: string }> }>();
  bench.compare.note(name, error.code === code ? null : `is refused as ${error.code}`);
}

const [notNow, without] = ["invalid-transition", "follow-up-not-consented"];

/** What cannot be asked for stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const ready = await begun(bench, [triaged]);
  const [one, over] = [caseId(ready), caseId(await begun(bench, [found("no-action"), closed]))];
  const states: (readonly [string, number, number, string, number, string])[] = [];
  const add = async (
    name: string,
    events: readonly Event[],
    [asks, askCode]: readonly [number, string],
    [opens, openCode]: readonly [number, string] = [409, notNow],
    more: Data = {},
  ) => states.push([name, await begun(bench, events, more), asks, askCode, opens, openCode]);
  await add("that is new", [], [409, notNow]);
  await add("whose follow-up was asked for", [triaged, asked], [409, notNow]);
  await add("whose follow-up arrived", [triaged, asked, delivered("sent")], [409, notNow]);
  await add("whose follow-up could not arrive", [triaged, asked, delivered("suppressed")], [409, notNow]);
  await add(
    "whose follow-up is over",
    [
      triaged,
      asked,
      ["follow-up-sent", { deliveryReference: "sent-1", channel: "sms", templateVersion: 1 }],
      ["follow-up-outcome-recorded", { outcome: "resolved" }],
    ],
    [409, notNow],
  );
  for (const disposition of ["duplicate", "spam", "redacted"])
    await add(`found to be ${disposition}`, [triaged, found(disposition)], [409, notNow]);
  await add(
    "whose response was redacted",
    [triaged, ["response-redacted", { scope: "response-content", reason: "asked-for" }]],
    [409, without],
  );
  await add(
    "whose customer changed their mind",
    [triaged, ["follow-up-consent-withdrawn", { consentVersion: version }]],
    [409, without],
  );
  for (const part of [
    { status: "not-granted" },
    { grantedAt: null },
    { version: "feedback-follow-up-v0" },
    { statement: "" },
    { subjectAccountId: "" },
    { purpose: "marketing" },
    { applicability: "every-response" },
  ])
    await add(`with a consent of ${JSON.stringify(part)}`, [triaged], [409, without], undefined, {
      consent: { ...consent, ...part },
    });

  const before = await stored(bench);
  for (const [name, n, asks, askCode, opens, openCode] of states) {
    await refused(bench, `a follow-up of a case ${name}`, asks, post(bench, followUp(caseId(n)), good), askCode);
    await refused(bench, `a case ${name}, opened again`, opens, post(bench, reopen(caseId(n))), openCode);
  }
  await refused(bench, "a follow-up of a closed case", 409, post(bench, followUp(over), good), notNow);
  await refused(bench, "a case that is not closed", 409, post(bench, reopen(one)), notNow);

  for (const [name, status, body] of [
    ["no JSON", 500, "{"],
    ["no body", 500, ""],
    ["null", 500, "null"],
    ["a list", 409, []],
    ["a text", 409, '"x"'],
    ["nothing", 409, {}],
    ["no version", 409, { consentVersion: null }],
    ["another version", 409, { consentVersion: `${version} ` }],
    ["a version that is a number", 409, { consentVersion: 1 }],
    ["a channel nobody has", 422, { ...good, channel: "post" }],
    ["a channel of another case", 422, { ...good, channel: "Email" }],
    ["a channel that is a list", 422, { ...good, channel: ["email"] }],
    ["an empty channel", 422, { ...good, channel: "" }],
  ] as const)
    await compare.same(`a follow-up with ${name}`, status, post(bench, followUp(one), body));
  // Only the native host looks at this before the page of the case has to hold it.
  for (const templateVersion of ["1", 1.5, 0, -1, 2 ** 31, true, [1]]) {
    const name = `a follow-up with template ${JSON.stringify(templateVersion)}`;
    await compare.alone(name, "native", post(bench, followUp(one), { ...good, templateVersion }), "front", 422);
  }

  for (const path of [followUp, reopen]) {
    const of = (one: string) => path(one).slice(one.length + 7);
    for (const [none, status] of [
      [caseId(999), 404],
      ["fbcase_", 404],
      ["fbcase_%F0%9F%90%89", 404],
      // Its page has it, and nothing was ever stored of it.
      [caseId(cases.fresh), 404],
      [`%20${caseId(cases.due)}%20`, 404],
      ["%20", 400],
      ["FBCASE_1", 400],
      [invitation(1), 400],
    ] as const)
      for (const body of [good, "null"])
        if (body === good || status === 400)
          await compare.same(`${of(none)} of ${none}, ${typeof body}`, status, post(bench, path(none), body));
    // The native host leaves a path with a zero to the TypeScript API.
    await compare.same(`${of("x")} of a zero`, 500, post(bench, path("fbcase_%00"), good), { relayed: true });
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Who may ask for a follow-up, and who may open a case again. */
export async function writers(bench: Bench) {
  await everyCaller(bench, ["support.notify", "support.platform.manage"], [["POST", followUp(caseId(999)), 404]]);
  await everyCaller(bench, "support.platform.manage", [["POST", reopen(caseId(999)), 404]]);
}

/** One host changes what the other changed, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, databases } = bench;
  for (const [n, body] of [
    good,
    { ...good, channel: "email", templateVersion: 3 },
    { ...good, channel: "sms", templateVersion: 1.0, more: "\u0000" },
    { ...good, channel: "rcs", templateVersion: null },
    { ...good, channel: null, templateVersion: 2 ** 31 - 1 },
  ].entries()) {
    const [here, there] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const events: Event[] = [
      triaged,
      ["assigned", { ownerId: owners.other }],
      ["priority-set", { priority: "low" }],
      ["due-date-set", { dueAt: ago(-9 * day) }],
      ["work-item-linked", { workItem: { kind: "support-request", reference: "sup-1" } }],
      ["work-item-unlinked", { workItem: { kind: "support-request", reference: "sup-1" } }],
    ];
    if (n % 2) events.push(["unassigned", { previousOwnerId: owners.other }], found("no-action"));
    const made = await begun(bench, events);
    const ask = post(bench, followUp(caseId(made)), body);
    const { native } = await compare.same(`a follow-up, ${here} ${n}`, 200, ask, { door: here });
    const told = () => {
      const { status, priority, ownerId, followUpStatus, followUpDeliveryStatus } = native.json<Told>();
      return [status, priority, ownerId, followUpStatus, followUpDeliveryStatus];
    };
    const [status, owner] = n % 2 ? ["actioned", null] : ["triaged", owners.other];
    expected(bench, `a follow-up, ${here} ${n}`, native, told, [status, "low", owner, "requested", "pending"]);
    // The answer was lost, say, and it is asked for again before the page has it.
    for (const door of [there, here]) await compare.same(`the follow-up again, ${door} ${n}`, 409, ask, { door });

    let at = events.length + 2;
    const more = [delivered(n % 2 ? "sent" : "suppressed"), found(n % 2 ? "spam" : "no-action"), closed];
    await tell(bench, made, more, at);
    at += more.length;
    const again = post(bench, reopen(caseId(made)));
    const { native: open } = await compare.same(`a case that is opened again, ${there} ${n}`, 200, again, {
      door: there,
    });
    expected(bench, `a case that is opened again, ${n}`, open, () => open.json<Told>().followUpStatus, "not-requested");
    for (const door of [here, there])
      await compare.same(`a case opened again and again, ${door} ${n}`, 409, again, { door });
    await bench.sync();
    // Whoever reads what was just changed waits for it.
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
    const query = `?caseId=${caseId(made)}`;
    const read = (later: number) => after(bench, `${toWatch}${query}`, { [context]: position + later }, operator);
    await watched(bench, `the case that was opened again, ${n}`, query, read(0));
    await compare.same(`the case before what comes next, ${n}`, 503, read(1));
    await compare.same(`a follow-up after all, ${here} ${n}`, 200, ask, { door: here });
  }
  await bench.sync();
}

/** Histories nobody writes. */
export async function histories(bench: Bench) {
  const { compare, databases } = bench;
  const page = async (n: number) => {
    for (const side of sides)
      await databases.on(side, context).query(
        `INSERT INTO customer_feedback_feedback_cases SELECT (jsonb_populate_record(row,
            jsonb_build_object('case_id', $1::text, 'stream_id', $2::text, 'invitation_id', $3::text, 'submission_idempotency_key', $3::text))).*
          FROM customer_feedback_feedback_cases row WHERE case_id = $4`,
        [caseId(n), streamOf(n), invitation(n), caseId(cases.untaken)],
      );
  };
  const both = async (name: string, n: number, asks: number, opens: number) => {
    await compare.same(`a follow-up of a case ${name}`, asks, post(bench, followUp(caseId(n)), good));
    await compare.same(`a case ${name}, opened again`, opens, post(bench, reopen(caseId(n))));
  };
  const early: Data = { ...consent };
  const { grantedAt: _, ...undated } = early;
  for (const [n, [name, events, asks, opens]] of (
    [
      ["that was never opened", [triaged], 404, 404],
      ["that began with something else", [["parked"], opening(701)], 404, 404],
      ["with an event nobody writes", [opening(702), triaged, ["parked"]], 500, 500],
      ["with an event of something else", [opening(703), triaged, ["survey.submitted"]], 500, 500],
      ["that was opened twice", [opening(704), closed, opening(704), triaged], 200, 409],
      ["whose consent has no time", [opening(705, { consent: undated }), triaged], 200, 409],
      ["nobody is told of", [opening(706, { sourceResponse: { subjectAccountId: "", rating: 1 } }), triaged], 200, 409],
    ] as const satisfies readonly (readonly [string, readonly Event[], number, number])[]
  ).entries()) {
    await tell(bench, 700 + n, events);
    await page(700 + n);
    await both(name, 700 + n, asks, opens);
  }
  // These are not cases the projections could keep, so nothing here is applied.
  const last = "SELECT max(global_position)::text AS last FROM event_store_events";
  for (const side of sides) {
    const db = databases.on(side, context);
    const position = (await db.query<{ last: string }>(last)).rows[0]!.last;
    await db.query(
      "UPDATE event_subscription_checkpoints SET last_global_position = $1 WHERE source_context_name = $2",
      [position, context],
    );
    await db.query(
      "UPDATE event_projection_recovery_markers SET last_global_position = $1 WHERE projection_key LIKE $2",
      [position, `%:${context}:v%`],
    );
  }
}

/** Somebody else has what a change needs, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const n = await begun(bench, [triaged]);
  const ask = post(bench, followUp(caseId(n)), good);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(n)]);
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(n),
        expectedVersion: 2,
        context: audit,
        events: [
          {
            eventType: "customer-feedback.case.priority-set",
            payload: {
              eventSchemaVersion: 1,
              caseId: caseId(n),
              priority: "urgent",
              actorId: owners.one,
              actedAt: ago(hour),
            },
          },
        ],
      },
    ]);
  for (const [name, hold, status] of [
    ["behind somebody else's change", beside, 409],
    ["that waits for a moment", row, 200],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`a follow-up ${name}`, status, ask);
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

const inserted = (kind: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = 'customer-feedback.case.${kind}'`,
});
const last = "attention-requested";

/** The host dies before or while a change is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  for (const [name, write, isStored] of [
    ["the case", inserted("reopened"), false],
    ["the notice", inserted(last), false],
    [
      "the commit",
      {
        ...inserted(last),
        kind: "CONSTRAINT",
        on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
      },
      true,
    ],
  ] as const satisfies readonly (readonly [string, Caught, boolean])[]) {
    const ask = post(bench, reopen(caseId(await begun(bench, [found("no-action"), closed]))));
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
    await compare.alone(`the other side at ${name}`, "typescript", ask, "front", isStored ? 200 : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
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
    await align(bench);
    // What was stored and never answered is there, so it is not opened twice.
    if (!isStored) await compare.same(`opened again after a death at ${name}`, 200, ask);
    for (const door of ["front", "back"] as const)
      await compare.same(`and once more after a death at ${name}, ${door}`, 409, ask, { door });
  }

  const ask = post(bench, reopen(caseId(await begun(bench, [found("no-action"), closed]))));
  const before = await stored(bench);
  const undo = await trap(native, false, inserted(last));
  await holding(native, async (caught) => {
    const { path, headers } = ask;
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method: "POST",
      path,
      headers: { ...headers, host: publicHost, "content-length": 0 },
    });
    left.on("error", () => {});
    left.end();
    await caught();
    left.destroy();
    // Long enough for the host to see it.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await until("the change of a caller who left", async () => (await stored(bench)) === before + 2);
  await undo();
  await compare.alone("the same change on the other side", "typescript", ask, "front", 200);
  await compare.same("the change of a caller who left, again", 409, ask);
  await bench.sync();
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  for (let round = 0; round < 3; round += 1) {
    const n = await begun(bench, [found("no-action"), closed]);
    for (const [name, ask, events] of [
      ["one case opened again many times", post(bench, reopen(caseId(n))), 2],
      ["one follow-up many times", post(bench, followUp(caseId(n)), good), 1],
    ] as const) {
      const before = await stored(bench);
      const answers = await atOnce(
        bench,
        name,
        [200, 409],
        Array.from({ length: crowded }, () => ask),
      );
      const done = answers.filter(({ status }) => status === 200).length;
      const more = (await stored(bench)) - before;
      compare.note(name, done === 1 && more === events ? null : `${done} answers and ${more} events`);
    }
  }
  const gaps = await databases.on("native", context).query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  compare.note("gaps in a stream", gaps.rows[0]!.count === "0" ? null : gaps.rows[0]!.count);
}
