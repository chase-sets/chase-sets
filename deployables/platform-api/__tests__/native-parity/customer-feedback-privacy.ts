import { createHash } from "node:crypto";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import { readable, type Answer, type Ask, type Door } from "./compare";
import { untold } from "./customer-feedback-exports";
import { invitation, owners, theirWords } from "./customer-feedback-fixtures";
import { operator } from "./customer-feedback-reads";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day, hour } from "./times";

export type Data = Readonly<Record<string, JsonValue>>;
type Event = readonly [kind: string, data?: Data];

export const context = "customer-feedback";
const may = <What extends string>(what: What) => `customer-feedback.privacy.${what}` as const;
const response = (one: string) => `/privacy/responses/${one}`;
export const redactions = (one: string) => `${response(one)}/redactions`;
export const holds = (one: string) => `${response(one)}/holds`;
const release = (one: string, hold: string) => `${holds(one)}/${hold}/release`;
const audit = "/privacy/audit";
export const runs = "/privacy/retention/runs";
export const post = ({ at }: Bench, path: string, body?: unknown) => at(path, operator, { method: "POST", body });
export const stored = (bench: Bench, side: Side = "native") => held.events(bench, side, context);
export const why = { reason: "asked-for" };

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) =>
  Promise.all(
    sides.map(
      async (side) => (await databases.on(side, context).query<Record<string, unknown>>(sql, [...values])).rows,
    ),
  );
export const count = async (bench: Bench, table: string) => {
  const told = await everywhere(bench, `SELECT count(*)::int AS count FROM ${table}`);
  return told.map(([row]) => row!.count).join(" and ");
};

export const maker = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: owners.one, forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** How many invitations were made here. Each has a number of its own. */
let made = 800;
export const streamOf = (n: number) =>
  `customer-feedback.csat-invitation-${createHash("sha256").update(`${n}`).digest("hex")}`;

/** Stores the first events of invitation `n` on both sides. */
async function tell({ databases }: Bench, n: number, events: readonly Event[]) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: streamOf(n),
      expectedVersion: "no_stream",
      context: maker,
      events: events.map(([kind, data]) => ({
        eventType: `customer-feedback.${kind}`,
        payload: { eventSchemaVersion: 1, invitationId: invitation(n), ...data },
      })),
    });
}

const surveyVersion = { surveyKind: "transactional-csat", surveyVersion: "csat.v1", questionVersion: "csat.q.v1" };
const asked = (n: number, before: number): Data => ({
  surveyVersion,
  provenance: {
    outcomeCode: "order.delivered",
    sourceContext: "ordering",
    subject: { entityType: "order", entityId: id("ord", n) },
    outcomeOccurredAt: ago(before + 3 * hour),
    outcomeIdempotencyKey: `delivered-${n}`,
    correlationId: `correlation-${n}`,
    samplingCohortKey: "cohort",
  },
  subjectAccountId: accounts.owner,
  subjectKind: "buyer",
});
const eligible = (n: number, before: number): Event => [
  "invitation.eligible",
  { ...asked(n, before), eligibleAt: ago(before + 2 * hour) },
];
const written = {
  subjectAccountId: accounts.owner,
  surveyVersion,
  rating: 5,
  comment: theirWords,
  followUpConsent: true,
  followUpConsentVersion: "feedback-follow-up-v1",
  followUpConsentStatement: "Chase Sets may contact me about this feedback response.",
  followUpConsentSubjectAccountId: accounts.owner,
  followUpConsentPurpose: "case-specific-follow-up",
  followUpConsentApplicability: "this-response-only",
} as const;

/** An invitation that a customer answered so long ago. Its page has it with the next sync. */
export async function answered(bench: Bench, before = day, more: Data = {}) {
  const n = (made += 1);
  const events: readonly Event[] = [
    eligible(n, before),
    [
      "invitation.issued",
      {
        ...asked(n, before),
        publicReference: `csatref_${n}`,
        samplingDecision: { included: true, cohortKey: "cohort", policySchemaVersion: 1 },
        samplingPolicySchemaVersion: 1,
        issuedAt: ago(before + 2 * hour),
        expiresAt: ago(before - 14 * day),
      },
    ],
    ["invitation.presented", { presentedAt: ago(before + hour) }],
    [
      "survey.submitted",
      {
        ...written,
        followUpConsentAt: ago(before),
        submissionIdempotencyKey: `submission-${n}`,
        submittedAt: ago(before),
        ...more,
      },
    ],
  ];
  await tell(bench, n, events);
  return { n, one: invitation(n), version: events.length };
}

/** Looks at what the native side says of a refusal. */
export async function refused(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  code: string,
  door: Door = "front",
) {
  const { native } = await bench.compare.same(name, status, ask, { door });
  const { error } = native.json<{ error: Readonly<{ code: string }> }>();
  bench.compare.note(name, error.code === code ? null : `is refused as ${error.code}`);
}

const audited = "customer_feedback_privacy_audit";

/** What one customer wrote is told to whoever may read it, and it is noted who did. */
export async function read(bench: Bench) {
  const { compare, at } = bench;
  const ask = (one: string) => at(response(one), operator);
  const whole = await answered(bench);
  const bare = await answered(bench, day, { comment: null, followUpConsent: false, followUpConsentAt: null });
  const unsent = (made += 1);
  await tell(bench, unsent, [eligible(unsent, day)]);
  await bench.sync();
  const { native } = await compare.same("what one customer wrote", 200, ask(whole.one));
  const comment = () => native.json<{ response: Data }>().response.comment;
  expected(bench, "what one customer wrote", native, comment, theirWords);
  await compare.same("an answer without words", 200, ask(bare.one));
  await compare.same("an invitation nobody answered", 200, ask(invitation(unsent)));
  await compare.same("what one customer wrote, by HEAD", 200, { ...ask(whole.one), method: "HEAD" });
  await compare.same("what one customer wrote, at the other", 200, ask(whole.one), { door: "back" });
  // Its page is there, and no event was ever stored of it.
  await compare.same("a page without a history", 200, ask(invitation(1)));
  for (const none of [invitation(999), "%20", "%F0%9F%90%89", `%20${whole.one}`])
    await compare.same(`what ${none} wrote`, 404, ask(none));
  await compare.same("what a zero wrote", 500, ask("%00"), { relayed: true });
  const told = await count(bench, audited);
  compare.note("who read it", told === "10 and 10" ? null : `is noted ${told} times`);

  // The page still has what was taken away.
  for (const scope of ["response-content", "direct-identifiers", "all-sensitive"]) {
    const { one } = await answered(bench);
    await bench.sync();
    const body = { ...why, scope, idempotencyKey: `gone-${scope}` };
    await compare.same(`${scope} is taken away`, 200, post(bench, redactions(one), body));
    const name = `what is left without ${scope}`;
    const { native: left } = await compare.same(name, 200, ask(one));
    const isRight = left.text.includes(written.comment.slice(0, 4)) === (scope === "direct-identifiers");
    compare.note(name, isRight ? null : "is wrong");
    await bench.sync();
    await compare.same(`what the page has without ${scope}`, 200, ask(one));
  }

  // Without a note of who asked, nobody is told.
  const write = { table: audited, on: `BEFORE INSERT ON ${audited}`, when: "true" };
  const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, write)));
  await compare.same("an answer nobody can note", 500, ask(whole.one));
  for (const drop of undo) await drop();
}

/** Histories nobody writes are not read, and nobody is noted to have read them. */
export async function histories(bench: Bench) {
  const { compare, at } = bench;
  const before = await count(bench, audited);
  const none: string[] = [];
  for (const [name, status, begins, kind] of [
    ["began with something else", 404, false, "invitation.dismissed"],
    ["holds what nobody writes", 500, true, "invitation.parked"],
  ] as const) {
    const n = (made += 1);
    const one = invitation(n);
    none.push(one);
    await tell(bench, n, [...(begins ? [eligible(n, day)] : []), [kind, { dismissedAt: ago(day) }]]);
    await everywhere(
      bench,
      `INSERT INTO customer_feedback_csat_invitations SELECT (jsonb_populate_record(row, jsonb_build_object(
          'invitation_id', $1::text, 'stream_id', $2::text, 'outcome_idempotency_key', $1::text))).*
        FROM customer_feedback_csat_invitations row WHERE invitation_id = $3`,
      [one, streamOf(n), invitation(1)],
    );
    await compare.same(`an invitation that ${name}`, status, at(response(one), operator));
    for (const [path, body] of [
      [redactions(one), { ...why, scope: "all-sensitive", idempotencyKey: "k" }],
      [holds(one), why],
      [release(one, "h"), why],
    ] as const)
      await compare.same(`${path} of one that ${name}`, status, post(bench, path, body));
  }
  compare.note("what cannot be read", (await count(bench, audited)) === before ? null : "is noted as read");
  // No projection could keep these, so nothing here is applied.
  await everywhere(bench, "DELETE FROM customer_feedback_csat_invitations WHERE invitation_id = ANY($1)", [none]);
  const last = "(SELECT max(global_position) FROM event_store_events)";
  for (const [table, where, value] of [
    ["event_subscription_checkpoints", "source_context_name = $1", context],
    ["event_projection_recovery_markers", "projection_key LIKE $1", `%:${context}:v%`],
  ] as const)
    await everywhere(bench, `UPDATE ${table} SET last_global_position = ${last} WHERE ${where}`, [value]);
}

/** Until when a file is kept is counted from now, on each side. */
const withoutLater = ({ text }: Answer) => readable(text.replace(/(?<="artifactExpiresAt":")[^"]+/gu, "later"));

/** Who did what to answers, from all three places it is noted in. */
export async function auditing(bench: Bench) {
  const { compare, at } = bench;
  const { one } = await answered(bench);
  await bench.sync();
  await compare.same("a hold to look at", 201, post(bench, holds(one), { ...why, holdId: "audited" }));
  await compare.same("its end", 200, post(bench, release(one, "audited"), why));
  await compare.same("a file to look at", 201, at("/export?reason=parity-check", operator), { told: withoutLater });
  await bench.sync();
  await compare.same("an answer to look at", 200, at(response(one), operator));
  for (const [query, rows] of [
    ["", null],
    ["?limit=1", 1],
    ["?limit=0003", 3],
    ["?limit=999999999", null],
    [`?invitationId=${one}`, 3],
    [`?invitationId=${one}&action=hold-placed`, 1],
    [`?action=sensitive-response-viewed&limit=9&invitationId=${one}`, 1],
    ["?invitationId=&action=", null],
    ["?action=sensitive-export&limit=500", null],
    ["?action=nobody", 0],
    // Somebody asked for it before, and was told that there is none.
    ["?invitationId=%F0%9F%90%89", 1],
    ["?%6cimit=2&limit=x", 2],
  ] as const) {
    const name = `what was done to answers by ${query}`;
    const { native } = await compare.same(name, 200, at(`${audit}${query}`, operator), { told: withoutLater });
    const { length } = native.json<{ items: readonly unknown[] }>().items;
    compare.note(name, (rows === null ? length > 0 : length === rows) ? null : `is ${length}`);
  }
  for (const limit of ["", "0", "000", "-1", "%2B1", "1.5", "1e2", "ten", "%201", "1234567890", "1%0A"])
    await refused(bench, `a limit of ${limit}`, 400, at(`${audit}?limit=${limit}`, operator), "invalid_limit");
  await compare.same("what was done by a zero", 500, at(`${audit}?action=%00`, operator));
  // Both wait for the pages, which hold a part of it.
  const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
  const position = Number((await bench.databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
  for (const [later, status] of [
    [0, 200],
    [1, 503],
  ] as const)
    for (const path of [`${audit}?limit=1`, response(one)]) {
      const ask = after(bench, path, { [context]: position + later }, operator);
      await compare.same(`${path} after ${later} more`, status, ask);
    }
}

/** What cannot be asked for stores nothing, and says why in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const { one } = await answered(bench);
  await bench.sync();
  const before = await stored(bench);
  for (const path of [redactions(one), holds(one), release(one, "h"), runs])
    for (const body of ["", "{", "null", "[]", "7", '"x"'])
      await refused(bench, `${path} with ${body || "nothing"}`, 400, post(bench, path, body), "invalid_request");
  const scope = "all-sensitive";
  const long = "a".repeat(129);
  for (const [path, code, bodies] of [
    [redactions(one), "invalid_redaction_scope", [{}, { scope: null }, { scope: "All-sensitive" }, { scope: [scope] }]],
    [
      redactions(one),
      "redaction_reason_and_idempotency_required",
      [
        { scope },
        { scope, ...why },
        { scope, ...why, idempotencyKey: " \t" },
        { scope, ...why, idempotencyKey: 7 },
        { scope, idempotencyKey: "k" },
        { scope, reason: "a b", idempotencyKey: "k" },
        { scope, reason: ["asked-for"], idempotencyKey: "k" },
      ],
    ],
    [
      redactions(one),
      "invalid_idempotency_key",
      ["a".repeat(201), "a\u0000b", "a\nb", "a\u0085b", "🐉".repeat(101)].map((idempotencyKey) => ({
        scope,
        ...why,
        idempotencyKey,
      })),
    ],
    [holds(one), "hold_reason_code_required", [{}, { reason: 7 }, { reason: "ab" }, { reason: "é-reason", holdId: 7 }]],
    [holds(one), "invalid_hold_id", [7, 0, false, [], {}, "a b", long, "é"].map((holdId) => ({ ...why, holdId }))],
    [release(one, "h"), "hold_release_reason_code_required", [{}, { reason: null }, { reason: "2nd-look" }]],
    [runs, "retention_mode_required", [{}, { mode: "Preview" }, { mode: null, batchLimit: 0 }]],
    [
      runs,
      "invalid_batch_limit",
      [0, -1, 1.5, "5", true, [], 2 ** 53, 1e300].map((batchLimit) => ({ mode: "preview", batchLimit, runId: 7 })),
    ],
    [runs, "invalid_run_id", ["", 7, "a b", "é", long].map((runId) => ({ mode: "execute", runId }))],
  ] as const satisfies readonly (readonly [string, string, readonly unknown[]])[])
    for (const body of bodies)
      await refused(bench, `${path} with ${JSON.stringify(body).slice(0, 90)}`, 400, post(bench, path, body), code);

  const good = { scope, ...why, idempotencyKey: "k" };
  for (const none of [invitation(999), "%20", "%F0%9F%90%89", invitation(1)])
    for (const [path, body] of [
      [redactions(none), good],
      [holds(none), why],
      [release(none, "h"), why],
    ] as const)
      await refused(bench, `${path} of nobody`, 404, post(bench, path, body), "not_found");
  // The native host refuses half a character before it looks at the member it is in.
  for (const [code, member] of [
    ["invalid_idempotency_key", { idempotencyKey: "a\ud83d" }],
    ["redaction_reason_and_idempotency_required", { reason: "a\ud83d" }],
  ] as const) {
    const half = post(bench, redactions(one), { ...good, ...member });
    for (const [side, right] of [
      ["typescript", code],
      ["native", "invalid_request"],
    ] as const) {
      const { text } = await compare.alone(`${code} for half a character`, side, half, "front", 400);
      compare.note(`${code} for half a character`, text.includes(`"${right}"`) ? null : `${side} says ${text}`);
    }
  }
  await compare.same("a hold on a zero", 500, post(bench, holds("%00"), why), { relayed: true });
  await refused(bench, "the end of no hold", 409, post(bench, release(one, "h"), why), "privacy_hold_mismatch");
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Who may do each of these. The TypeScript does not say of what kind its refusals are. */
export async function callers(bench: Bench) {
  const { at, compare, fixture } = bench;
  const one = invitation(999);
  for (const [caller, own] of Object.entries(fixture.callers))
    for (const [method, path, permission, status] of [
      ["GET", response(one), may("view-comments"), 404],
      ["HEAD", response(one), may("view-comments"), 404],
      ["GET", `${audit}?limit=0`, may("audit-feedback-privacy"), 400],
      ["POST", redactions(one), may("redact-feedback"), 400],
      ["POST", holds(one), may("manage-feedback-holds"), 400],
      ["POST", release(one, "h"), may("manage-feedback-holds"), 400],
      ["POST", runs, may("redact-feedback"), 400],
    ] as const) {
      const name = `${method} ${path} by ${caller}`;
      const right = refusal(own, permission);
      const ask = at(path, caller as CallerName, method === "POST" ? { method, body: {} } : { method });
      if (right) await untold(bench, name, ask, right);
      else await compare.same(name, status, ask);
    }
}

/** Holds and redactions of one answer, some at either host, before and after the page has each. */
export async function decided(bench: Bench) {
  const { compare, databases } = bench;
  const latest = async (side: Side) => {
    const sql = `SELECT payload->>'holdId' AS hold FROM event_store_events
      WHERE event_type = 'customer-feedback.response.privacy-hold-placed' ORDER BY global_position DESC LIMIT 1`;
    return (await databases.on(side, context).query<{ hold: string }>(sql)).rows[0]!.hold;
  };
  for (const [round, isSynced] of [true, false, true].entries()) {
    const { one } = await answered(bench);
    await bench.sync();
    const doors: readonly Door[] = round % 2 ? ["back", "front"] : ["front", "back"];
    let step = 0;
    const change = async (name: string, status: number, path: string, body: unknown, events: number, code?: string) => {
      const door = doors[(step += 1) % 2]!;
      const before = await stored(bench);
      const title = `${name}, ${door} ${round}`;
      if (code) await refused(bench, title, status, post(bench, path, body), code, door);
      else await compare.same(title, status, post(bench, path, body), { door });
      const more = (await stored(bench)) - before;
      compare.note(title, more === events ? null : `stored ${more} events`);
      if (isSynced) await bench.sync();
    };
    const redact = (scope: string, idempotencyKey: string) => ({ ...why, scope, idempotencyKey });
    const [active, over, used] = ["privacy_hold_active", "privacy_hold_released", "idempotency_key_reused"];
    await change("a hold", 201, holds(one), { reason: " Legal-Case ", holdId: " h_1 " }, 1);
    await change("the same hold", 201, holds(one), { ...why, holdId: "h_1" }, 0);
    await change("a second hold", 409, holds(one), why, 0, active);
    await change("a redaction of what is held", 409, redactions(one), redact("all-sensitive", "k0"), 0, active);
    await change("the end of another hold", 409, release(one, "h_2"), why, 0, "privacy_hold_mismatch");
    await change("the end of the hold", 200, release(one, "h_1"), why, 1);
    await change("its end again", 200, release(one, "h_1"), why, 0);
    await change("the hold that ended", 409, holds(one), { ...why, holdId: "h_1" }, 0, over);
    await change("a hold without a name", 201, holds(one), { ...why, holdId: [null, "", "  "][round] }, 1);
    const names = { typescript: await latest("typescript"), native: await latest("native") };
    compare.note("a hold without a name", names.native.startsWith("cfhold_") ? null : `is ${names.native}`);
    const ends = (side: Side) => post(bench, release(one, names[side]), why);
    await compare.same(`the end of a hold without a name, ${round}`, 200, ends);
    if (isSynced) await bench.sync();
    await change("a hold that ended before another", 409, holds(one), { ...why, holdId: "h_1" }, 0, over);
    if (round === 0) {
      await change("everything goes", 200, redactions(one), redact("all-sensitive", " k1 "), 1);
      await change("everything goes again", 200, redactions(one), redact("all-sensitive", "k2"), 0);
      await change("a part of what is gone", 200, redactions(one), redact("response-content", "k3"), 0);
      await change("a part under the key of all", 200, redactions(one), redact("direct-identifiers", "k1"), 0);
    } else {
      await change("the words go", 200, redactions(one), redact("response-content", "k1"), 1);
      await change("the words go again", 200, redactions(one), redact("response-content", "k2"), 0);
      for (const scope of ["direct-identifiers", "all-sensitive"])
        await change(`${scope} under the key of the words`, 409, redactions(one), redact(scope, "k1"), 0, used);
      await change("who it was goes", 200, redactions(one), redact("direct-identifiers", "🐉".repeat(100)), 1);
      await change("what is left goes", 200, redactions(one), redact("all-sensitive", "k3"), 0);
    }
    await change("a hold on what is gone", 201, holds(one), { ...why, holdId: "a".repeat(128) }, 1);
    await bench.sync();
    await compare.same(`what is left of it, ${round}`, 200, bench.at(response(one), operator));
  }
}
