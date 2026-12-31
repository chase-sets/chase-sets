import { createHash } from "node:crypto";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer, Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { caseId, caseWords, placed } from "./platform-operations-case-fixtures";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { operator, paths } from "./platform-operations-reads";
import { ago, day, hour } from "./times";
import { deaths, times } from "./writes";

export type Line = Readonly<Record<string, unknown>>;
export type Data = Readonly<Record<string, JsonValue>>;
export type Event = readonly [kind: string, data?: Data, metadata?: Data];
export type Door = "front" | "back";

const context = "platform-operations";
export const at = (before: number) => ago(before).replace("456Z", "Z");
export const doors = ["front", "back"] as const;

/** What either party can do here: the last part of its path, and what an answer calls it when it is done. */
const steps = {
  escalate: ["escalate", "escalated"],
  cancel: ["cancel", "cancelled"],
  close: ["close", "closed"],
  "return-condition-dispute": ["return-condition-dispute", "return-condition-disputed"],
  "decline-offer": [`offers/${id("sof", 1)}/decline`, "offer-declined"],
} as const;
type Step = keyof typeof steps;
const all = Object.keys(steps) as readonly Step[];

/** What a page signs: the step, with what it asks for as both hosts write it down. */
export const signed = (step: string, payload: Line) =>
  createHash("sha256")
    .update(JSON.stringify({ version: 1, actionKind: step, payload }))
    .digest("hex");
const reason = { reason: caseWords };
const asked: Readonly<Record<Step, Line>> = {
  escalate: reason,
  cancel: reason,
  close: {},
  "return-condition-dispute": reason,
  "decline-offer": { summary: caseWords },
};
const payloadOf = (step: Step, body: Line = asked[step]): Line =>
  step === "decline-offer" ? { offerId: id("sof", 1), summary: body.summary ?? null } : body;

let tried = 0;
/** The name of an attempt nobody made yet. */
export const attempt = () => `parity_attempt-${String((tried += 1)).padStart(12, "0")}`;
export type Of = Readonly<{ key?: string; hash?: string; body?: unknown; path?: string; caller?: CallerName }>;
/** An attempt of a party, which has a name and a hash. */
export const tries = (
  { at: ask }: Bench,
  one: string,
  { key = attempt(), hash, body, path, caller }: Of & Readonly<{ path: string; caller: CallerName }>,
): Ask =>
  ask(`${paths.cases}/${one}/${path}`, caller, {
    method: "POST",
    body,
    headers: { ...(key && { "Idempotency-Key": key }), ...(hash && { "X-Support-Request-Hash": hash }) },
  });
/** One step of the buyer, or of the seller where only one can do it. */
const party = (bench: Bench, one: string, step: Step, { caller, ...of }: Of = {}): Ask =>
  tries(bench, one, {
    hash: signed(step, payloadOf(step)),
    body: asked[step],
    path: steps[step][0],
    caller: caller ?? (step === "return-condition-dispute" ? "stranger" : "owner"),
    ...of,
  });
export const staff = ({ at: ask }: Bench, one: string, step: string, body?: unknown) =>
  ask(`${paths.queue}/${one}/${step}`, operator, { method: "POST", ...(body === undefined ? {} : { body }) });
const late = ({ at: ask }: Bench, body?: unknown) =>
  ask(`${paths.queue}/escalate-overdue`, operator, { method: "POST", ...(body === undefined ? {} : { body }) });

export const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
export const streamOf = (one: string) => `support.support-request-${one}`;
const told = (one: string, events: readonly Event[]) =>
  events.map(([kind, data, metadata]) => ({
    eventType: `support.support-request.${kind}`,
    payload: { supportRequestId: one, ...data },
    ...(metadata && { metadata }),
  }));

/** Stores events of one request on both sides. */
export async function tell({ databases }: Bench, one: string, events: readonly Event[], expectedVersion = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: streamOf(one),
      expectedVersion: expectedVersion || "no_stream",
      context: audit,
      events: told(one, events),
    });
}

/** How many were opened here. Each has a number of its own. */
let made = 40_000;
export const opened = (change: Data = {}): Event => [
  "opened",
  {
    orderId: id("ord", made),
    orderTotalAmount: "40.00",
    buyerAccountId: accounts.owner,
    sellerAccountId: accounts.stranger,
    flowType: "product-damaged",
    status: "waiting-on-seller",
    priority: "normal",
    openedByAccountId: accounts.owner,
    openedByRole: "buyer",
    openedAt: at(day),
    deliveredAt: null,
    postDeliveryOpenWindowDays: null,
    sellerResponseDueAt: at(-2 * day),
    supportReviewDueAt: at(-4 * day),
    sellerConditionAttestationDueAt: null,
    orderReturnContext: [],
    returnInvestigation: null,
    checklist: [],
    ...change,
  },
];
const response: Data = {
  responseId: id("srp", 1),
  responseType: "offer-partial-refund",
  submittedByAccountId: accounts.stranger,
  submittedByRole: "seller",
  summary: caseWords,
  submittedAt: at(3 * hour),
  offerId: id("sof", 1),
};
/** An offer of the seller that waits for the buyer. */
const offered = (): Event => [
  "response-recorded",
  {
    status: "waiting-on-buyer",
    response,
    offer: {
      offerId: id("sof", 1),
      responseId: id("srp", 1),
      offeredByAccountId: accounts.stranger,
      offeredByRole: "seller",
      pendingWithRole: "buyer",
      responseType: "offer-partial-refund",
      resolutionType: "partial-refund",
      refundAmount: "5.00",
      summary: caseWords,
      offeredAt: at(3 * hour),
      status: "pending",
      decidedByAccountId: null,
      decidedByRole: null,
      decidedAt: null,
      decisionSummary: null,
    },
  },
];
export const resolved = (
  resolutionType: string,
  refundAmount = resolutionType === "no-action" ? null : "40.00",
): Event => [
  "resolved",
  {
    orderId: id("ord", made),
    flowType: "product-damaged",
    resolution: {
      resolutionType,
      refundAmount,
      summary: caseWords,
      resolvedByAccountId: accounts.platform,
      resolvedByRole: "support",
      resolvedAt: at(2 * hour),
      responsibility: "undetermined",
      evidenceBasis: { type: "operator-finding", reference: "support-policy.parity.v1" },
      responsibilityReasonCode: "product-damaged.conflicting-evidence",
    },
    autoCloseDueAt: at(-7 * day),
  },
];
const back = () => resolved("return-for-refund");
const over = () => resolved("no-action");
export const closed = (): Event => ["closed", { orderId: id("ord", made), closedAt: at(hour) }];
export const cancelled = (): Event => [
  "cancelled",
  { orderId: id("ord", made), cancelledAt: at(hour), reason: caseWords },
];
export const delivered = (): Event => [
  "return-delivered",
  {
    orderId: id("ord", made),
    deliveredAt: at(hour),
    returnRefundReleaseDueAt: at(-5 * day),
    recordedByAccountId: accounts.platform,
    recordedByRole: "support",
  },
];

/** A request of its own with these events after the one that opens it. */
export async function begins(bench: Bench, change: Data, ...events: readonly (() => Event)[]) {
  const one = caseId((made += 1));
  await tell(bench, one, [opened(change), ...events.map((event) => event())]);
  return one;
}
/** One whose page has it by now. */
export async function begun(bench: Bench, change: Data, ...events: readonly (() => Event)[]) {
  const one = await begins(bench, change, ...events);
  await bench.sync();
  return one;
}
/** One on which the step can be done. */
const ready = (bench: Bench, step: Step | "return-delivery") =>
  ({
    escalate: () => begun(bench, {}),
    cancel: () => begun(bench, {}),
    close: () => begun(bench, {}, over),
    "decline-offer": () => begun(bench, {}, offered),
    "return-delivery": () => begun(bench, {}, back),
    "return-condition-dispute": () => begun(bench, {}, back, delivered),
  })[step]();

const refusedAs = ({ compare }: Bench, name: string, answer: Answer, message: string) => {
  const { error } = answer.json<{ error?: Line }>();
  compare.note(name, error?.message === message ? null : `is refused with ${String(error?.message)}`);
};
/** Both refuse it with the same status and words, which are these. */
export async function refused(
  bench: Bench,
  name: string,
  status: number,
  message: string,
  ask: AskOf,
  door: Door = "front",
) {
  const { native } = await bench.compare.same(name, status, ask, { door });
  refusedAs(bench, name, native, message);
}
/** Each has words of its own for it, or another status. */
export async function each({ compare }: Bench, name: string, typescript: number, native: number, ask: AskOf) {
  const statuses = { typescript, native };
  for (const side of sides)
    await compare.alone(name, side, typeof ask === "function" ? ask(side) : ask, "front", statuses[side]);
}
export async function nothing(bench: Bench, name: string, during: () => Promise<void>) {
  const before = await stored(bench);
  await during();
  bench.compare.note(name, (await stored(bench)) === before ? null : "was stored");
}

const noAttempt = "invalid-participant-attempt";
const noText = "invalid-participant-text";
const unavailable = "support-request-unavailable";
const notRecorded = "participant-command-not-recorded";
/** What a party cannot ask for, and what neither of them can do now. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const [one, own, returned, arrived, done, ended, dropped, ofSeller, ofBoth] = [
    await begun(bench, {}),
    await begun(bench, {}, offered),
    await begun(bench, {}, back),
    await begun(bench, {}, back, delivered),
    await begun(bench, {}, over),
    await begun(bench, {}, over, closed),
    await begun(bench, {}, cancelled),
    await begun(bench, { openedByAccountId: accounts.stranger, openedByRole: "seller" }, offered),
    await begun(bench, { sellerAccountId: accounts.owner }),
  ];
  await nothing(bench, "what a party cannot do", async () => {
    for (const step of all) {
      for (const [name, of] of [
        ["no name", { key: "" }],
        ["no hash", { hash: "" }],
        ["a short name", { key: "a".repeat(21) }],
        ["a long name", { key: "a".repeat(129) }],
        ["a name with a dot", { key: `${"a".repeat(22)}.` }],
        ["a hash in capitals", { hash: "A".repeat(64) }],
        ["a short hash", { hash: "a".repeat(63) }],
        ["no name, and no JSON", { key: "", body: "{" }],
      ] as const)
        await refused(bench, `${step} with ${name}`, 400, noAttempt, party(bench, own, step, of));
      for (const body of ["", "{", '{"reason":}'])
        await each(bench, `${step} that is no JSON: ${body}`, 400, 400, party(bench, own, step, { body }));
      const noBody = step === "decline-offer" ? "invalid-participant-body" : noAttempt;
      for (const body of ["null", "[]", '"x"', "7"])
        await refused(bench, `${step} that is ${body}`, 400, noBody, party(bench, own, step, { body }));
      const more = { body: { ...asked[step], orderId: "ord_1" } };
      const unknown = party(bench, own, step, more);
      await refused(bench, `${step} with more`, 400, "unknown-participant-field", unknown);
      const other = party(bench, own, step, { hash: "0".repeat(64) });
      await refused(bench, `${step} with another hash`, 400, "participant-hash-mismatch", other);
      for (const target of ["ord_1", "sup_", "sup_a%20", `sup_${"a".repeat(81)}`, "%F0%9F%90%89"]) {
        const none = party(bench, target, step, more);
        await refused(bench, `${step} of ${target}`, 400, "invalid-participant-target", none);
      }
      await refused(bench, `${step} of nobody's`, 403, unavailable, party(bench, caseId(999_999), step));
      await refused(bench, `${step} of a page without events`, 403, unavailable, party(bench, placed.quiet, step));
      const others = party(bench, own, step, { caller: "recovery", ...more });
      await refused(bench, `${step} of others`, 403, unavailable, others);
    }
    for (const step of ["escalate", "cancel", "return-condition-dispute"] as const)
      for (const [name, body] of [
        ["no reason", {}],
        ["a reason of spaces", { reason: " \t\u00a0\ufeff" }],
        ["a number for a reason", { reason: 7 }],
        ["a reason that is too long", { reason: "🐉".repeat(2_001) }],
        ["a reason that is too long with its spaces", { reason: `${"a".repeat(4_000)} ` }],
      ] as const)
        await refused(bench, `${step} with ${name}`, 400, noText, party(bench, own, step, { body }));
    for (const [name, body] of [
      ["spaces", { summary: " " }],
      ["no text", { summary: false }],
      ["too much", { summary: "a".repeat(4_001) }],
    ] as const)
      await refused(bench, `an answer of ${name}`, 400, noText, party(bench, own, "decline-offer", { body }));
    const named = party(bench, own, "decline-offer", { body: { offerId: id("sof", 1) } });
    await refused(bench, "an answer that names its offer", 400, "invalid-participant-body", named);
    for (const offer of ["%20", "a".repeat(129)]) {
      const none = party(bench, own, "decline-offer", { path: `offers/${offer}/decline` });
      await refused(bench, `an answer to the offer ${offer.slice(0, 9)}`, 400, noText, none);
    }
    const noDecline = "Closed support requests cannot decline offers.";
    const noEscalation = "Closed support requests cannot be escalated.";
    const notOver = "Only resolved support requests can be closed.";
    const notBack = "This case has no return awaiting inspection to dispute.";
    const notTheirs = "This support offer is waiting on the other party.";
    const dispute = "return-condition-dispute";
    for (const [name, status, message, target, step, caller] of [
      ["an answer without an offer", 400, "No pending support offer is available.", one, "decline-offer"],
      ["an answer of who made the offer", 400, notTheirs, own, "decline-offer", "stranger"],
      ["an answer after the end", 400, noDecline, done, "decline-offer"],
      ["to support after the end", 400, noEscalation, done, "escalate"],
      ["to support after it was cancelled", 400, noEscalation, dropped, "escalate"],
      ["the end of one that is open", 400, notOver, one, "close"],
      ["the end of a cancelled one", 400, notOver, dropped, "close"],
      ["the end of a closed one", 409, notRecorded, ended, "close"],
      ["one cancelled again", 409, notRecorded, dropped, "cancel"],
      ["one cancelled after its end", 400, "Resolved support requests cannot be cancelled.", ended, "cancel"],
      ["one cancelled by the other", 403, "participant-cancel-refused", one, "cancel", "stranger"],
      ["one of the seller cancelled by the buyer", 403, "participant-cancel-refused", ofSeller, "cancel"],
      ["the buyer about a return", 403, "participant-dispute-refused", arrived, dispute, "owner"],
      ["one who is both about a return", 403, "participant-dispute-refused", ofBoth, dispute, "owner"],
      ["a return that did not arrive", 400, notBack, returned, dispute],
    ] as readonly (readonly [string, number, string, string, Step, CallerName?])[])
      for (const door of doors)
        await refused(bench, `${name}, ${door}`, status, message, party(bench, target, step, { caller }), door);

    // No text of the database holds it, which neither host knows before it stores it.
    const zero = { reason: "a\0" };
    const holdsZero = party(bench, one, "escalate", { body: zero, hash: signed("escalate", zero) });
    await refused(bench, "a reason with a zero", 503, "participant-authority-unavailable", holdsZero);
    const half = '{"reason":"\\ud800"}';
    const holdsHalf = party(bench, one, "escalate", { body: half, hash: signed("escalate", { reason: "\ud800" }) });
    await each(bench, "a reason with half a letter", 503, 400, holdsHalf);
    // The native host leaves a path with a zero to the TypeScript API.
    await compare.same("a zero", 400, party(bench, "sup%00", "escalate"), { relayed: true });
  });
  await align(bench);
}

/** Who may do something about a request. */
export async function writers(bench: Bench) {
  const nobodys = caseId(999_999);
  const own = all.map((step) => ["POST", `${paths.cases}/${nobodys}/${steps[step][0]}`, 400] as const);
  await everyCaller(bench, "support.manage", own);
  const theirs = ["escalate", "cancel", "close", "return-delivery"];
  await everyCaller(bench, "support.platform.manage", [
    ...theirs.map((step) => ["POST", `${paths.queue}/${nobodys}/${step}`, 400] as const),
    // Every one that is late is a page without events, which is passed over.
    ["POST", `${paths.queue}/escalate-overdue`, 200],
  ]);
}

/** Asks what became of an attempt. */
export const looks = ({ at: ask }: Bench, one: string, step: string, hash: string, key: string, caller: CallerName) =>
  ask(`${paths.cases}/${one}/participant-attempts/${key}?actionKind=${step}&requestHash=${hash}`, caller);
const look = (bench: Bench, one: string, step: Step, key: string, caller: CallerName) =>
  looks(bench, one, step, signed(step, payloadOf(step)), key, caller);
/** What the other party is told who then tries the same. */
const tooLate: Readonly<Record<Step, number>> = {
  escalate: 409,
  cancel: 403,
  close: 409,
  "return-condition-dispute": 403,
  "decline-offer": 400,
};

/** What is told, whatever the order: a receipt that was read again has the order of the database. */
export const members = (answer: Answer) => Object.entries(answer.json<Line>()).sort();
/** What a party did at one host is known at the other, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, databases } = bench;
  for (const step of all)
    for (const [n, here] of doors.entries()) {
      const there = doors[1 - n]!;
      const one = await ready(bench, step);
      const name = `${step}, ${here}`;
      const [caller, other]: readonly [CallerName, CallerName] =
        step === "return-condition-dispute" ? ["stranger", "owner"] : ["owner", "stranger"];
      const key = attempt();
      const ask = party(bench, one, step, { key });
      const became = async (when: string, outcome: string) => {
        const { native } = await compare.same(`${name}: ${when}`, 200, look(bench, one, step, key, caller));
        expected(bench, `${name}: ${when}`, native, () => native.json<Line>().outcome, outcome);
      };
      await became("before it", "not-recorded");
      const { native } = await compare.same(name, 200, ask, { door: here });
      expected(bench, name, native, () => [native.json<Line>().id, native.json<Line>().status], [one, steps[step][1]]);
      const before = await stored(bench);
      const again = async (when: string) => {
        for (const door of [there, here]) {
          const { native: twice } = await compare.same(`${name}, ${when}, ${door}`, 200, ask, { door });
          expected(bench, `${name}, ${when}`, twice, () => members(twice), members(native));
          const another = party(bench, one, step === "close" ? "escalate" : "close", { key, caller });
          await refused(bench, `${name}, ${when}, for another`, 409, "participant-attempt-conflict", another, door);
        }
      };
      await again("again");
      await became("before its page", "confirming");
      await bench.sync();
      await again("once its page has it");
      await became("once its page has it", "committed");
      // The same name is another attempt when somebody else gives it.
      const theirs = party(bench, one, step, { key, caller: other });
      await compare.same(`${name}, by the other`, tooLate[step], theirs, { door: there });
      compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
      const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
      const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
      for (const who of ["owner", "stranger"] as const) {
        const read = after(bench, `${paths.cases}/${one}`, { [context]: position }, who);
        await compare.same(`the request after ${name}, for ${who}`, 200, read);
      }
    }

  // One request goes on at the other host each time.
  const one = await begun(bench, {}, offered);
  const summary = "é🐉".repeat(1_333);
  const hash = signed("decline-offer", payloadOf("decline-offer", { summary }));
  const declined = party(bench, one, "decline-offer", { body: { summary: ` ${summary}` }, hash });
  await compare.same("a long answer to an offer", 200, declined);
  const empty = { body: { summary: "" }, hash: signed("decline-offer", payloadOf("decline-offer", {})) };
  const another = party(bench, await begun(bench, {}, offered), "decline-offer", empty);
  await compare.same("an answer without words", 200, another, { door: "back" });
  const taken = party(bench, one, "escalate", { caller: "stranger" });
  await refused(bench, "one that support has already", 409, notRecorded, taken);
  await compare.same("cancelled behind it", 200, party(bench, one, "cancel"), { door: "back" });
  await compare.same("the first of them again", 200, declined);
  // A return can come back after its request was closed.
  const slow = await begun(bench, {}, back, closed, delivered);
  for (const [door, status] of [
    ["front", 200],
    ["back", 400],
  ] as const)
    await compare.same(`a slow return, ${door}`, status, party(bench, slow, "return-condition-dispute"), { door });
  await bench.sync();
}

/** A value without a text and without a number. */
const odd = { toString: 1 };
/** What support cannot do about a request. */
export async function staffRefusals(bench: Bench) {
  const { compare } = bench;
  const [one, returned, arrived, done, dropped] = [
    await begun(bench, {}),
    await begun(bench, {}, back),
    await begun(bench, {}, back, delivered),
    await begun(bench, {}, over),
    await begun(bench, {}, cancelled),
  ];
  await nothing(bench, "what support cannot do", async () => {
    for (const step of ["escalate", "cancel", "close", "return-delivery"]) {
      for (const [name, which] of [
        ["one nobody knows", caseId(999_999)],
        ["one in small letters", one.toLowerCase()],
        ["one with a space", `%20${one}`],
        ["a dragon", "%F0%9F%90%89"],
      ] as const) {
        const none = staff(bench, which, step, reason);
        await refused(bench, `${step} of ${name}`, 400, "Support request not found.", none);
      }
      const unopened = staff(bench, placed.quiet, step, reason);
      await refused(bench, `${step} of a page without events`, 400, "Support request must be opened first.", unopened);
      await compare.same(`${step} of a zero`, 400, staff(bench, "sup%00", step, reason), { relayed: true });
    }
    for (const step of ["escalate", "cancel"]) {
      for (const body of [undefined, "", "{"])
        await compare.same(`${step} of no JSON: ${body}`, 500, staff(bench, one, step, body));
      const why = `Support ${step === "cancel" ? "cancellation" : "escalation"} must include a reason.`;
      for (const body of ["[]", "7", {}, { reason: null }, { reason: " \ufeff" }, { reason: [] }])
        await refused(bench, `${step} with ${JSON.stringify(body)}`, 400, why, staff(bench, one, step, body));
      const none = "Cannot read properties of null (reading 'reason')";
      await refused(bench, `${step} of null`, 400, none, staff(bench, one, step, "null"));
      await each(bench, `${step} without a text`, 400, 400, staff(bench, one, step, { reason: odd }));
      await each(bench, `${step} with a zero`, 400, 400, staff(bench, one, step, { reason: "\0" }));
      await each(bench, `${step} with half a letter`, 400, 500, staff(bench, one, step, '{"reason":"\\ud800"}'));
    }
    const comes = (body: unknown) => staff(bench, returned, "return-delivery", body);
    const noTime = "Cannot read properties of null (reading 'deliveredAt')";
    await refused(bench, "a return of null", 400, noTime, comes("null"));
    await each(bench, "a return with half a letter", 400, 500, comes('{"deliveredAt":"\\ud800"}'));
    const which = "Return delivery must record a timestamp.";
    for (const deliveredAt of ["", "yesterday", "2026-02-30", "2026-12-01T25:00:00Z", " 2026-12-01"])
      await refused(bench, `a return that came at ${deliveredAt}`, 400, which, comes({ deliveredAt }));
    const noEscalation = "Closed support requests cannot be escalated.";
    const notOver = "Only resolved support requests can be closed.";
    const notBack = "This case has no return-for-refund refund awaiting return delivery.";
    for (const [target, step, message] of [
      [done, "escalate", noEscalation],
      [dropped, "escalate", noEscalation],
      [done, "cancel", "Resolved support requests cannot be cancelled."],
      [one, "close", notOver],
      [dropped, "close", notOver],
      [one, "return-delivery", notBack],
      [arrived, "return-delivery", notBack],
    ] as const)
      for (const door of doors) {
        const ask = staff(bench, target, step, reason);
        await refused(bench, `${step} too late or too early, ${door}`, 400, message, ask, door);
      }
    for (const [name, status, body] of [
      ["null", 500, "null"],
      ["a part of one", 500, { limit: 1.5 }],
      ["ten", 500, { limit: "ten" }],
      ["a value without a number", 500, { limit: odd }],
      // Every one that is late is a page without events, which is passed over.
      ["no JSON", 200, "{"],
      ["nothing", 200, undefined],
      ["a list", 200, []],
      ["many", 200, { limit: "1e9" }],
    ] as const)
      await compare.same(`what is late, of ${name}`, status, late(bench, body));
  });
  await align(bench);
}

/** What support did at one host is known at the other, before and after the page has it. */
export async function staffAcross(bench: Bench) {
  const { compare } = bench;
  const comes = [undefined, { deliveredAt: 7 }, { deliveredAt: "2026-12-20 10:00Z" }, { deliveredAt: at(day) }];
  for (const [step, bodies, status] of [
    ["escalate", [reason, { reason: ` ${caseWords} ` }], "escalated"],
    ["cancel", [{ reason: 7 }, { reason: ["a", null, 1] }], "cancelled"],
    ["close", [undefined, "{"], "closed"],
    ["return-delivery", [...comes, { deliveredAt: "2026-12-20T10:00:07.5+05:30" }, "{"], "return-delivered"],
  ] as const)
    for (const [n, body] of bodies.entries()) {
      const [here, there]: readonly [Door, Door] = n % 2 ? ["back", "front"] : ["front", "back"];
      const one = await ready(bench, step);
      const name = `${step} ${n}, ${here}`;
      const ask = staff(bench, one, step, body);
      const { native } = await compare.same(name, 200, ask, { door: here });
      expected(bench, name, native, () => native.json<Line>().status, status);
      const before = await stored(bench);
      const isOnce = step !== "return-delivery";
      for (const when of ["before its page", "after its page"]) {
        for (const door of [there, here]) {
          const again = await compare.same(`${name} again, ${when}, ${door}`, isOnce ? 200 : 400, ask, { door });
          if (isOnce)
            expected(bench, `${name} again`, again.native, () => again.native.json<Line>(), native.json<Line>());
        }
        await bench.sync();
      }
      compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
      for (const who of ["owner", "stranger"] as const)
        await compare.same(`the request after ${name}, for ${who}`, 200, bench.at(`${paths.cases}/${one}`, who));
      // Its seller goes on where support left it.
      const dispute = party(bench, one, "return-condition-dispute");
      if (!isOnce) await compare.same(`the seller after ${name}`, 200, dispute, { door: there });
    }
  await bench.sync();
}

/** Somebody else's event of a request, after so many. */
export const beside =
  ({ databases }: Bench, one: string, expectedVersion: number) =>
  (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(one),
        expectedVersion,
        context: audit,
        events: told(one, [["response-reminder-emitted", { remindedAt: at(hour) }]]),
      },
    ]);
/** Asks while somebody else has the request, and until they let it go. */
export const during = async (
  bench: Bench,
  hold: Parameters<typeof held.blocking>[1],
  answers: () => Promise<unknown>,
) => {
  await held.blocking(
    bench,
    hold,
    async (release) => {
      const answer = answers();
      await held.waiting(bench, context);
      await release();
      await answer;
    },
    context,
  );
  await align(bench);
};

/** All that is late goes to support at once. What is there, or was done meanwhile, is passed over. */
export async function overdue(bench: Bench) {
  const { compare, databases } = bench;
  // The pages without events are not late any more.
  for (const side of sides)
    await databases.on(side, context).query(
      `UPDATE support_request_pages SET seller_response_due_at = NULL, support_review_due_at = NULL
        WHERE 'support.support-request-' || support_request_id NOT IN (SELECT stream_id FROM event_store_streams)`,
    );
  const ask = async (name: string, body: unknown, escalated: number, door: Door = "front") => {
    const { native } = await compare.same(name, 200, late(bench, body), { door });
    expected(bench, name, native, () => native.json<Line>().escalated, escalated);
  };
  await ask("nothing is late", undefined, 0);
  const isLate = { sellerResponseDueAt: at(hour) };
  const taken = (): Event => [
    "escalated",
    { escalatedAt: at(hour), reason: "Late.", escalatedByAccountId: null, escalatedByRole: null },
  ];
  for (const [n, door] of doors.entries()) {
    const other = doors[1 - n]!;
    await begun(bench, isLate);
    await begun(bench, { supportReviewDueAt: at(1) }, offered);
    await begun(bench, isLate, taken);
    // Support has this one, and its page does not say so yet.
    const known = await begun(bench, isLate);
    await compare.same("one that support took", 200, staff(bench, known, "escalate", reason));
    await ask(`all that are late, ${door}`, { limit: "250" }, 2, door);
    await ask(`all that are late again, ${other}`, { limit: 250 }, 0, other);
    await bench.sync();
    await ask(`all that are late once their pages have it, ${other}`, { limit: 250 }, 0, other);
  }
  await ask("the first of the queue", { limit: 0 }, 0);

  // The one that somebody else has comes first, and the next one still goes to support.
  const one = await begun(bench, { sellerResponseDueAt: at(2 * hour) });
  await begun(bench, isLate);
  await during(bench, beside(bench, one, 1), () => ask("what is late behind somebody else", { limit: 250 }, 1));
  await bench.sync();
  await ask("what is late after somebody else", { limit: 250 }, 1);
  await bench.sync();

  // This one ended, and its page does not say so yet.
  const gone = await begun(bench, { sellerResponseDueAt: at(2 * hour) });
  const end = cancelled();
  await begun(bench, isLate);
  await tell(bench, gone, [end], 1);
  await ask("what is late behind one that ended", { limit: 250 }, 1);
  await bench.sync();

  // A return in dispute is resolved and waits for support. It takes no place among the late ones.
  const disputed = await begun(bench, isLate, back, delivered);
  await compare.same("a return in dispute", 200, party(bench, disputed, "return-condition-dispute"));
  await begun(bench, isLate);
  await ask("what is late beside a return in dispute", { limit: 250 }, 1);
  await bench.sync();
}

const escalated = (key: string, one: string): Event => [
  "escalated",
  { escalatedAt: at(hour), reason: caseWords, escalatedByAccountId: accounts.owner, escalatedByRole: "buyer" },
  {
    participantAttempt: {
      attemptId: key,
      requestHash: signed("escalate", reason),
      actionKind: "escalate",
      targetId: one,
    },
  },
];
/** Histories nobody writes. */
export async function histories(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, events] of [
    ["an attempt without its receipt", (one) => [escalated(attempt(), one)]],
    ["a receipt without its attempt", () => [["participant-attempt-recorded"]]],
    [
      "a receipt that says nothing",
      (one) => [escalated(attempt(), one), ["participant-attempt-recorded", { targetId: one }]],
    ],
    ["one that was opened twice", () => [opened()]],
    ["one about another", () => [["cancelled", { ...cancelled()[1], supportRequestId: caseId(999_998) }]]],
    ["a history no host wrote", () => [["parked"]]],
  ] as readonly (readonly [string, (one: string) => readonly Event[]])[]) {
    const one = await begun(bench, {});
    await tell(bench, one, events(one), 1);
    for (const step of all)
      for (const door of doors)
        await refused(bench, `${step} of ${name}, ${door}`, 503, "history-invalid", party(bench, one, step), door);
    const { native } = await compare.same(
      `an attempt of ${name}`,
      200,
      look(bench, one, "escalate", attempt(), "owner"),
    );
    expected(bench, `an attempt of ${name}`, native, () => native.json<Line>(), {
      outcome: "unknown",
      reason: "history-invalid",
    });
    // What no host wrote is not told to support as if they could mend it.
    if (name === "a history no host wrote")
      await each(bench, `support about ${name}`, 400, 500, staff(bench, one, "escalate", reason));
  }

  // Every part of a receipt is compared with what it is of.
  const one = await begun(bench, {});
  await compare.same("a step with its receipt", 200, party(bench, one, "escalate"));
  await paired(bench);
  const place = "WHERE stream_id = $1 AND stream_version = 3";
  const before = new Map<Side, Data>();
  for (const side of sides) {
    const sql = `SELECT payload FROM event_store_events ${place}`;
    const { rows } = await databases.on(side, context).query<{ payload: Data }>(sql, [streamOf(one)]);
    before.set(side, rows[0]!.payload);
  }
  const write = async (change: Data) => {
    for (const side of sides) {
      const payload = JSON.stringify({ ...before.get(side), ...change });
      await databases
        .on(side, context)
        .query(`UPDATE event_store_events SET payload = $2 ${place}`, [streamOf(one), payload]);
    }
  };
  for (const change of [
    { tenantId: "tnt_other" },
    { accountId: accounts.stranger },
    { attemptId: "b".repeat(22) },
    { requestHash: "0".repeat(64) },
    { actionKind: "cancel" },
    { firstVersion: 1 },
    { factsHash: "0".repeat(64) },
    { result: null },
    { more: 1 },
  ]) {
    await write(change);
    const name = `a receipt with another ${Object.keys(change)[0]}`;
    for (const door of doors)
      await refused(bench, `${name}, ${door}`, 503, "history-invalid", party(bench, one, "cancel"), door);
  }
  await write({});
  await compare.same("a receipt as it was", 200, party(bench, one, "cancel"));
  await align(bench);
}

/** Somebody else has the request a step is of, for a moment or for longer. */
export async function heldUp(bench: Bench) {
  const behind = "Expected stream version does not match current version.";
  const one = await begun(bench, {});
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(one)]);
  const escalate = () => party(bench, one, "escalate");
  await during(bench, beside(bench, one, 1), () =>
    refused(bench, "a party behind somebody else", 409, "participant-concurrency-unknown", escalate()),
  );
  await during(bench, beside(bench, one, 2), () =>
    refused(bench, "support behind somebody else", 400, behind, staff(bench, one, "escalate", reason)),
  );
  for (const [name, ask] of [
    ["a party that waits for a moment", escalate()],
    ["support that waits for a moment", staff(bench, one, "cancel", reason)],
  ] as const)
    await during(bench, row, () => bench.compare.same(name, 200, ask));
  await bench.sync();
}

/** The host dies before or while a step is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const again = async (name: string, ask: Ask) => {
    const before = await stored(bench);
    for (const door of doors) await compare.same(`${name}, ${door}`, 200, ask, { door });
    compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
  };
  for (const [name, step, asks, events, fails] of [
    ["a party", "cancel", (one: string) => party(bench, one, "cancel"), 2, 503],
    ["support", "close", (one: string) => staff(bench, one, "close"), 1, 400],
  ] as const) {
    const kinds = deaths(`support.support-request.${steps[step][1]}`);
    for (const death of kinds) {
      const ask = asks(await ready(bench, step));
      await dies(bench, death, ask, fails);
      if (!death[2]) await compare.same(`${name} after a death at ${death[0]}`, 200, ask);
      await again(`${name} once more after a death at ${death[0]}`, ask);
    }
    const ask = asks(await ready(bench, step));
    await leaves(bench, kinds[0][1], ask, events);
    await again(`${name} who left, again`, ask);
  }
  // The receipt is stored with its event or not at all.
  const ask = party(bench, await ready(bench, "escalate"), "escalate");
  await dies(bench, deaths("support.support-request.participant-attempt-recorded")[0], ask, 503);
  await compare.same("a party after a death at the receipt", 200, ask);
  await again("a party once more after a death at the receipt", ask);
  await bench.sync();
}

/** A receipt holds a hash of its events, which have times of their own on each side. */
export async function paired({ compare, databases }: Bench) {
  const sql = `SELECT payload ->> 'factsHash' AS hash FROM event_store_events
    WHERE event_type = 'support.support-request.participant-attempt-recorded' ORDER BY global_position`;
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => (await databases.on(side, context).query<{ hash: string | null }>(sql)).rows),
  );
  compare.note("receipts", typescript!.length === native!.length ? null : "are more on one side");
  for (const [index, { hash }] of typescript!.entries()) {
    const other = native![index]?.hash;
    if (hash && other) compare.twins.pair(hash, other);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (const step of all) {
    const same = party(bench, await ready(bench, step), step);
    const alike = times(() => same);
    const answers = await crowd(bench, `one ${step} many times`, [200], alike, () => 2);
    const ways = new Set(answers.map((answer) => JSON.stringify(members(answer)))).size;
    compare.note(`one ${step} many times`, ways === 1 ? null : `is told in ${ways} ways`);
    const one = await ready(bench, step);
    const others = times(() => party(bench, one, step));
    const tries = await crowd(bench, `many ${step}`, [200, 409, 400], others, () => 2);
    const done = tries.filter(({ status }) => status === 200).length;
    compare.note(`many ${step}`, done === 1 ? null : `are done ${done} times`);
  }
  for (const step of ["escalate", "cancel", "close"] as const) {
    const same = staff(bench, await ready(bench, step), step, reason);
    const alike = times(() => same);
    await crowd(bench, `support, ${step} many times`, [200, 400], alike, () => 1);
  }
  // One call looks at no more than 250 requests, and more than that are open by now.
  await bench.sync();
  for (const side of sides) await bench.databases.on(side, context).query("DELETE FROM support_request_pages");
  const some = 3;
  for (let n = 0; n < some; n += 1) await begun(bench, { sellerResponseDueAt: at(hour) });
  const lots = times(() => late(bench, { limit: 250 }));
  await crowd(bench, "all that are late many times", [200], lots, () => some);
  await bench.sync();
  await gaps(bench);
}
