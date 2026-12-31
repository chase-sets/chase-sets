import { AUTH_SESSION_COOKIE_NAME } from "@chase-sets/auth-context";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { expected } from "./payments-reads";
import { caseId, caseWords, placed } from "./platform-operations-case-fixtures";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { colleagues, document, keys } from "./platform-operations-fixtures";
import { forgotten } from "./platform-operations-policies";
import { operator, paths } from "./platform-operations-reads";
import {
  at,
  audit,
  begins,
  begun,
  beside,
  closed,
  delivered,
  doors,
  during,
  each,
  nothing,
  refused,
  resolved,
  staff,
  streamOf,
  tell,
  type Door,
  type Event,
  type Line,
} from "./platform-operations-support-steps";
import { day } from "./times";
import { deaths, times } from "./writes";

const context = "platform-operations";
type Then = () => Event;
type PerSide<Value> = Readonly<Record<Side, Value>>;
/** A request with the remedy that was proposed for it, which each side has given ids of its own. */
type Of = Readonly<{ one: string; remedy: PerSide<string>; coverage: PerSide<string | null> }>;

/** How much of a remedy its seller and the platform pay, in percent. */
const fundings = { "seller-funded": [100, 0], "platform-funded": [0, 100], split: [75, 25] } as const;
type Funding = keyof typeof fundings;
const directives = ["no-return", "return-to-seller", "return-to-platform"] as const;
/** The effect a refund waits for. */
const waits = {
  immediate: null,
  "carrier-accepted": "carrier-accepted",
  delivered: "return-delivered",
  "facility-intake": "facility-intake",
  "operator-release": "operator-release",
} as const;
const triggers = Object.keys(waits) as readonly (keyof typeof waits)[];
const letGo = "operator-release";
const refund = "refund-completion";

let named = 0;
const key = () => `parity-remedy-${(named += 1)}`;
const why = { reasonCode: "reviewed", rationale: caseWords, evidenceReferences: ["photo:1", "note:2"] };
/** What support proposes for a decision of 40.00, or of another amount. */
const terms = (funding: Funding = "seller-funded", more: Line = {}, amount = 40): Line => {
  const [sellerFundedAmount, platformFundedAmount] = fundings[funding].map((share) =>
    ((amount * share) / 100).toFixed(2),
  );
  return {
    ...why,
    remedy: { kind: "full-refund", amount: amount.toFixed(2), currencyCode: "USD" },
    allocation: { sellerFundedAmount, platformFundedAmount, currencyCode: "USD", fundingKind: funding },
    returnDirective: "no-return",
    refundTrigger: "immediate",
    reasonCode: "customer-protection",
    idempotencyKey: key(),
    ...more,
  };
};
/** Another part of what is paid, or of who pays it. */
const but = (part: "allocation" | "remedy", change: Line): Line => ({
  [part]: { ...(terms()[part] as Line), ...change },
});

const previews = (bench: Bench, one: string, body: unknown) => staff(bench, one, "remedy-proposals/preview", body);
const proposes = (bench: Bench, one: string, body: unknown) => staff(bench, one, "remedy-proposals", body);
const says = (more: Line = {}): Line => ({ ...why, idempotencyKey: key(), ...more });
/** The yes of the operator who proposes, or of a colleague. */
const approves = (bench: Bench, one: string, more: Line = {}, colleague?: number): Ask => {
  const ask = staff(bench, one, "remedy-proposals/approve", says(more));
  if (colleague === undefined) return ask;
  const cookie = `${AUTH_SESSION_COOKIE_NAME}=${colleagues[colleague]!.secret}`;
  return { ...ask, headers: { ...ask.headers, cookie } };
};
const corrects = (bench: Bench, one: string, more: Line = {}) => staff(bench, one, "remedy-corrections", says(more));
/** A step whose path names the remedy. */
const toRemedy =
  (bench: Bench, { one, remedy }: Pick<Of, "one" | "remedy">, path: string, body: unknown): AskOf =>
  (side) =>
    staff(bench, one, `remedies/${remedy[side]}/effects${path}`, body);
const releases = (bench: Bench, of: Of, more: Line = {}) => toRemedy(bench, of, "", says({ effect: letGo, ...more }));
const waives = (bench: Bench, of: Of, effect: string, more: Line = {}) =>
  toRemedy(bench, of, `/${effect}/override`, says(more));
const retries = (bench: Bench, of: Of, effect: string, more: Line = {}) =>
  toRemedy(bench, of, `/${effect}/retry`, says(more));

/** A decision to refund, whose refund waits for a return. That of any other goes with the decision, so no remedy pays it. */
const onReturn =
  (amount?: string): Then =>
  () =>
    resolved("return-for-refund", amount);
/** A request that support decided so, which its page has by now. */
const decided = (bench: Bench, ...events: readonly Then[]) => begun(bench, {}, onReturn(), ...events);

/** What each side calls the remedy of a request. */
async function found(bench: Bench, one: string): Promise<Of> {
  const find = async (side: Side) => {
    const { rows } = await bench.databases.on(side, context).query<{ remedy: string; coverage: string | null }>(
      `SELECT payload #>> '{workflow,terms,remedyId}' AS remedy, payload #>> '{workflow,terms,coverageId}' AS coverage
        FROM event_store_events
        WHERE stream_id = $1 AND event_type = 'support.support-request.remedy-proposed'`,
      [streamOf(one)],
    );
    return rows[0]!;
  };
  const [typescript, native] = [await find("typescript"), await find("native")];
  return {
    one,
    remedy: { typescript: typescript.remedy, native: native.remedy },
    coverage: { typescript: typescript.coverage, native: native.coverage },
  };
}
/** Proposes a remedy at both sides. */
async function proposed(bench: Bench, name: string, one: string, body: Line, door: Door = "front"): Promise<Of> {
  await bench.compare.same(name, 200, proposes(bench, one, body), { door });
  return found(bench, one);
}

type Fact = Readonly<{ effect: string; outcome?: string; source?: string; when?: string }>;
const financial = ["coverage-reservation", "settlement-reconciliation"];
let facts = 0;
/** What other contexts tell of a remedy, as the worker stores it. */
async function told({ databases }: Bench, { one, remedy, coverage }: Of, ...given: readonly Fact[]) {
  const all = given.map((fact) => ({ source: `fact-${(facts += 1)}`, ...fact }));
  for (const side of sides) {
    const db = databases.on(side, context);
    const { rows } = await db.query<{ version: number }>(
      "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1",
      [streamOf(one)],
    );
    await createPostgresEventStore({ pool: db }).appendToStream({
      streamId: streamOf(one),
      expectedVersion: rows[0]!.version,
      context: audit,
      events: all.map(({ effect, outcome = "satisfied", source, when = at(day) }) => ({
        eventType: "support.support-request.remedy-effect-recorded",
        payload: {
          supportRequestId: one,
          remedyId: remedy[side],
          coverageId: financial.includes(effect) ? coverage[side] : null,
          fact: {
            effect,
            outcome,
            sourceFactType: "parity.fact",
            sourceFactId: source,
            idempotencyKey: source,
            occurredAt: when,
            reasonCode: "parity",
            refundId: effect === refund ? id("rfd", 1) : null,
            amount: null,
            currencyCode: null,
            allocation: null,
          },
        },
      })),
    });
  }
}
const reserved: Fact = { effect: "coverage-reservation" };
const paid: Fact = { effect: refund };
const settled: Fact = { effect: "settlement-reconciliation" };
const failed = (fact: Fact, outcome = "failed-retryable"): Fact => ({ ...fact, outcome });

/** A remedy that was proposed, and whose page has what became of it so far. */
async function begin(bench: Bench, name: string, body: Line, ...given: readonly Fact[]) {
  const of = await proposed(bench, `the proposal of ${name}`, await decided(bench), body);
  if (given.length > 0) await told(bench, of, ...given);
  await bench.sync();
  return of;
}
/** One that the seller pays, and that one yes has started. */
async function started(bench: Bench, name: string, more: Line = {}, ...given: readonly Fact[]) {
  const of = await begin(bench, name, terms("seller-funded", more), ...given);
  await bench.compare.same(`the yes to ${name}`, 200, approves(bench, of.one));
  await bench.sync();
  return of;
}
/** Nobody can say yes any more, because what was reserved has run out. */
async function runsOut({ databases }: Bench, { one }: Of) {
  for (const side of sides)
    await databases.on(side, context).query(
      `UPDATE event_store_events
        SET payload = jsonb_set(payload, '{workflow,reservationExpiresAt}', '"2026-12-01T00:00:00.000Z"')
        WHERE stream_id = $1 AND event_type = 'support.support-request.remedy-proposed'`,
      [streamOf(one)],
    );
}

/** As if support had decided on a refund that goes with the decision. */
async function refundedAtOnce({ databases }: Bench, one: string) {
  for (const side of sides) {
    const db = databases.on(side, context);
    await db.query(
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{resolution,resolutionType}', '"full-refund"')
        WHERE stream_id = $1 AND event_type = 'support.support-request.resolved'`,
      [streamOf(one)],
    );
    await db.query(
      `UPDATE support_request_pages SET resolution = jsonb_set(resolution, '{resolutionType}', '"full-refund"')
        WHERE support_request_id = $1`,
      [one],
    );
  }
}

const kinds = {
  proposed: "support.support-request.remedy-proposed",
  coverage: "support.support-request.platform-coverage-requested.v1",
  approved: "support.support-request.remedy-approved",
  authorized: "support.support-request.remedy-authorized.v1",
  recorded: "support.support-request.remedy-effect-recorded",
  waived: "support.support-request.remedy-effect-waived",
  corrected: "support.support-request.remedy-correction-requested",
  released: "support.support-request.refund-released.v1",
  completed: "support.support-request.remedy-completed.v1",
} as const;
/** How many events of a kind a request has on the native side. */
async function count({ databases }: Bench, { one }: Pick<Of, "one">, kind: keyof typeof kinds) {
  const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1 AND event_type = $2";
  const native = databases.on("native", context);
  const { rows } = await native.query<{ count: number }>(sql, [streamOf(one), kinds[kind]]);
  return rows[0]!.count;
}
/** Money moves by this event alone. */
async function refunds(bench: Bench, name: string, of: Pick<Of, "one">, wanted: number) {
  const refunded = await count(bench, of, "released");
  bench.compare.note(name, refunded === wanted ? null : `releases ${refunded} refunds, not ${wanted}`);
}
/** The request as its parties and support read it. */
async function reads({ compare, at: ask }: Bench, name: string, one: string) {
  for (const who of ["owner", "stranger"] as const)
    await compare.same(`${name}, for ${who}`, 200, ask(`${paths.cases}/${one}`, who));
  await compare.same(`${name}, for support`, 200, ask(`${paths.queue}/${one}`, operator), { relayed: true });
}

const notFound = "Support request not found.";
const unopened = "Support request must be opened first.";
const noReason = "The selected reason is not eligible for platform funding.";
const noEvidence = "A platform remedy requires at least one evidence reference.";
const muchEvidence = "A platform remedy supports at most 20 evidence references of 200 characters each.";
/** It has no text. */
const odd = { toString: 1 };
/** What is wrong with a key, wherever one is asked for. */
const keysNobodyMakes = (most: number) =>
  (
    [
      ["no key", undefined, "is required."],
      ["a number for a key", 7, "is required."],
      ["a key of spaces", " \ufeff", "is required."],
      ["a long key", "a".repeat(most + 1), `must be ${most} characters or fewer.`],
      ["a key with a bell", "a\u0007b", "contains characters that cannot be used."],
    ] as const
  ).map(([name, idempotencyKey, words]) => [name, `The idempotency key ${words}`, { idempotencyKey }] as const);

/** What cannot be proposed, which a look at it says in the same words. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const [one, much, tooMuch, open, over, ended, returned, taken] = [
    await decided(bench),
    await begun(bench, {}, onReturn("600.00")),
    await begun(bench, {}, onReturn("5000.01")),
    await begun(bench, {}),
    await begun(bench, {}, () => resolved("no-action")),
    await decided(bench, closed),
    await decided(bench, delivered),
    await decided(bench),
  ];
  const [whole, part] = [
    await begun(bench, {}, () => resolved("full-refund")),
    await begun(bench, {}, () => resolved("partial-refund")),
  ];
  await proposed(bench, "one that is there", taken, terms());
  const noDecision = "A monetary support decision is required before proposing a remedy.";
  const gone = "This case's refund was already sent with the decision, so it can't be paid again through a remedy.";
  const noMoney = "Money amount must be a signed decimal at or below 9999999999.99.";
  const noTrigger = "The selected refund trigger is not allowed by the active policy.";
  const otherAmount = "Proposed remedy amount must match the decided refund amount.";
  const whoPays = "Say who pays for the remedy: the seller, Chase Sets, or both.";
  const otherPays = "Who pays for the remedy does not match the amounts entered.";
  const noCurrency = "Platform-coverage currency must be a three-letter code.";
  const noException = "A policy-approved return exception reason is required.";
  const steps = [
    ["a look at", previews],
    ["a proposal of", proposes],
  ] as const;
  await nothing(bench, "what cannot be proposed", async () => {
    for (const [name, message, body, target = one] of [
      ["one for no reason", noReason, { reasonCode: undefined }],
      ["one for another reason", noReason, { reasonCode: "goodwill" }],
      ["one with a trigger nobody knows", noTrigger, { refundTrigger: "later" }],
      ["a cent less", otherAmount, but("remedy", { amount: "39.99" })],
      ["less than nothing", otherAmount, but("remedy", { amount: "-40.00" })],
      ["no amount", noMoney, { remedy: null }],
      ["an amount in words", noMoney, but("remedy", { amount: "40,00" })],
      ["a kind nobody knows", "Unknown buyer remedy kind: credit", but("remedy", { kind: "credit" })],
      ["no currency", noCurrency, but("remedy", { currencyCode: "dollar" })],
      ["one paid in no currency", noCurrency, but("allocation", { currencyCode: "" })],
      ["one paid by nobody", whoPays, { allocation: "all" }],
      ["one paid by somebody nobody knows", whoPays, but("allocation", { fundingKind: "buyer-funded" })],
      [
        "one paid by nobody, with a trigger nobody knows",
        whoPays,
        { ...but("allocation", { fundingKind: undefined }), refundTrigger: "later" },
      ],
      [
        "one paid in another currency",
        "Liability allocation currency must match the authorized remedy currency.",
        but("allocation", { currencyCode: "EUR" }),
      ],
      [
        "one paid with less than nothing",
        "Money amount must be a non-negative decimal at or below 9999999999.99.",
        but("allocation", { sellerFundedAmount: "-1.00" }),
      ],
      [
        "one paid with a cent less",
        "Liability allocation components must sum exactly to the authorized remedy amount.",
        but("allocation", { sellerFundedAmount: "39.99" }),
      ],
      [
        "one of the seller that the platform pays a part of",
        otherPays,
        but("allocation", { sellerFundedAmount: "30.00", platformFundedAmount: "10.00" }),
      ],
      ["one of both that the seller pays", otherPays, but("allocation", { fundingKind: "split" })],
      [
        "one of the platform that both pay",
        otherPays,
        {
          allocation: { ...(terms("split").allocation as Line), fundingKind: "platform-funded" },
        },
      ],
      ["one with a return to nobody", "Unknown return directive: to-me", { returnDirective: "to-me" }],
      ["much without a return", noException, terms("seller-funded", {}, 600), much],
      [
        "much for another exception",
        noException,
        terms("seller-funded", { returnExceptionReasonCode: "goodwill" }, 600),
        much,
      ],
      [
        "too much",
        "Remedy amount exceeds the approveElevated amount limit.",
        terms("seller-funded", {}, 5_000.01),
        tooMuch,
      ],
      ["one before the decision", noDecision, {}, open],
      ["one for a decision without money", noDecision, {}, over],
      ["one after the end", noDecision, {}, ended],
      ["one for all of it, which was refunded", gone, {}, whole],
      ["one for a part, which was refunded", gone, { refundTrigger: "later" }, part],
      ["one for nobody's", notFound, {}, caseId(999_999)],
    ] as readonly (readonly [string, string, Line, string?])[])
      for (const door of doors)
        for (const [step, ask] of steps) {
          const sent = terms("seller-funded", body);
          await refused(bench, `${step} ${name}, ${door}`, 400, message, ask(bench, target, sent), door);
        }

    for (const [name, message, body] of [
      ...keysNobodyMakes(200),
      ["no rationale", "A platform remedy proposal requires a rationale.", { rationale: " \ufeff" }],
      ["no evidence", noEvidence, { evidenceReferences: [] }],
      ["evidence of spaces", noEvidence, { evidenceReferences: " \n\n " }],
      ["much evidence", muchEvidence, { evidenceReferences: Array.from({ length: 21 }, (_, n) => n) }],
      ["long evidence", muchEvidence, { evidenceReferences: ["a".repeat(201)] }],
    ] as readonly (readonly [string, string, Line])[])
      for (const door of doors) {
        const ask = proposes(bench, one, terms("seller-funded", body));
        await refused(bench, `a proposal with ${name}, ${door}`, 400, message, ask, door);
      }
    for (const [step, ask] of steps) {
      for (const body of [undefined, "", "{"])
        await compare.same(`${step} no JSON: ${body}`, 500, ask(bench, one, body));
      const none = "Cannot read properties of null (reading 'remedy')";
      await refused(bench, `${step} null`, 400, none, ask(bench, one, "null"));
      const first = ask === proposes ? "The idempotency key is required." : noReason;
      await refused(bench, `${step} a list`, 400, first, ask(bench, one, []));
      await each(bench, `${step} one without a text`, 400, 400, ask(bench, one, terms("split", { reasonCode: odd })));
      await compare.same(`${step} one for a zero`, 400, ask(bench, "sup%00", terms()), { relayed: true });
    }
    for (const [name, native, rationale] of [
      ["a zero", 400, "a\0"],
      ["half a letter", 500, "\ud800"],
    ] as const) {
      const ask = proposes(bench, one, terms("seller-funded", { rationale }));
      await each(bench, `a proposal with ${name}`, 400, native, ask);
    }
    const other = "This support request already has a different remedy proposal.";
    for (const door of doors)
      await refused(bench, `another proposal, ${door}`, 400, other, proposes(bench, taken, terms()), door);
  });

  await compare.same("a look at a remedy of a return", 200, previews(bench, returned, terms()));
  await compare.same("the refund of that return", 200, staff(bench, returned, "return-refund/release"));
  const late = "The return refund of this case was already released.";
  await nothing(bench, "a proposal after the refund", async () => {
    for (const door of doors)
      await refused(bench, `a proposal after the refund, ${door}`, 400, late, proposes(bench, returned, terms()), door);
    await bench.sync();
    for (const [step, ask] of steps)
      await refused(bench, `${step} one after the refund`, 400, late, ask(bench, returned, terms()));
  });

  // One that was proposed before such a remedy was refused is shown and named again, and nobody can say yes to it.
  const body = terms();
  const { one: old } = await proposed(bench, "one of a decision that is changed", await decided(bench), body);
  await bench.sync();
  await refundedAtOnce(bench, old);
  await nothing(bench, "a remedy beside the refund of its decision", async () => {
    await compare.same("a look at one beside a refund", 200, previews(bench, old, body));
    for (const door of doors) {
      await compare.same(`the same proposal beside a refund, ${door}`, 200, proposes(bench, old, body), { door });
      await refused(bench, `a yes beside a refund, ${door}`, 400, gone, approves(bench, old), door);
    }
  });
  await bench.sync();
  await align(bench);
}

/** Who may take each step. */
export async function writers(bench: Bench) {
  const one = `${paths.queue}/${caseId(999_999)}`;
  const effects = `${one}/remedies/${id("rmd", 1)}/effects`;
  const yes = ["support.remedies.approve", "support.remedies.approve-elevated"] as const;
  await everyCaller(bench, "support.remedies.propose", [
    ["POST", `${one}/remedy-proposals/preview`, 400],
    ["POST", `${one}/remedy-proposals`, 400],
    ["POST", `${one}/remedy-proposals/approve`, 400, { needs: yes }],
    ["POST", `${one}/remedy-corrections`, 400, { needs: "support.remedies.correct" }],
    ["POST", effects, 400, { needs: "support.remedies.override-return" }],
    ["POST", `${effects}/${letGo}/retry`, 400, { needs: "support.remedies.retry" }],
    ["POST", `${effects}/${letGo}/override`, 400, { needs: "support.remedies.waive" }],
    ["POST", `${one}/return-refund/release`, 400, { needs: "support.platform.manage" }],
  ]);
}

/** Every remedy, from a look at it until all is done, with each step at one host or the other. */
export async function everyRule(bench: Bench) {
  const { compare } = bench;
  type Case = Readonly<{ name: string; body: Line; one: string; steps: readonly string[]; approvals: number }>;
  const cases: Case[] = [];
  const add = async (name: string, body: Line, approvals = 1, amount = "40.00") => {
    const steps = [
      body.returnDirective === "no-return" ? null : "return-label-available",
      waits[body.refundTrigger as keyof typeof waits],
      body.returnDirective === "return-to-platform" ? "facility-intake" : null,
    ].filter((step) => step !== null);
    const one = await begins(bench, {}, onReturn(amount));
    cases.push({ name, body, one, steps: [...new Set(steps)], approvals });
  };
  for (const funding of Object.keys(fundings) as Funding[])
    for (const returnDirective of directives)
      for (const refundTrigger of triggers) {
        const name = `${funding}, ${returnDirective}, ${refundTrigger}`;
        await add(name, terms(funding, { returnDirective, refundTrigger }), funding === "split" ? 2 : 1);
      }
  const exception = { returnExceptionReasonCode: "lost-return", evidenceReferences: " photo:1\n\nphoto:1 \nnote:2" };
  await add("much without a return", terms("seller-funded", exception, 600), 2, "600.00");
  await add(
    "much of the platform",
    terms("platform-funded", { returnDirective: "return-to-seller" }, 600),
    2,
    "600.00",
  );
  await add("what needs a stronger yes", terms("seller-funded", {}, 250.01), 1, "250.01");
  const oddly = {
    remedy: { kind: ["partial-refund"], amount: 40, currencyCode: " usd " },
    allocation: {
      ...(terms().allocation as Line),
      sellerFundedAmount: " 40 ",
      platformFundedAmount: 0,
      currencyCode: "usd",
    },
    rationale: ` ${caseWords}\n`,
    evidenceReferences: [7, null, " 7 ", ["a", "b"]],
    idempotencyKey: " an odd key ",
    returnExceptionReasonCode: false,
  };
  await add("one that is sent oddly", terms("seller-funded", oddly));
  await bench.sync();

  const door = (n: number) => doors[n % 2]!;
  const all: (Case & Readonly<{ of: Of; isEarly: boolean }>)[] = [];
  for (const [n, one] of cases.entries()) {
    await compare.same(`a look at ${one.name}`, 200, previews(bench, one.one, one.body), { door: door(n + 1) });
    const of = await proposed(bench, `a proposal of ${one.name}`, one.one, one.body, door(n));
    // What others tell can come before the yes, and has to where the yes is the last step.
    const isEarly = one.steps.length === 0 || n % 2 === 0;
    const isCovered = of.coverage.native !== null;
    await told(bench, of, ...(isCovered ? [reserved] : []), ...(isEarly ? [paid, settled] : [failed(settled)]));
    all.push({ ...one, of, isEarly });
  }
  await bench.sync();
  for (const { name, one } of all) await reads(bench, `${name}, before its yes`, one);
  for (const [n, { name, one, approvals }] of all.entries())
    for (const [index, colleague] of (approvals === 2 ? ([0, 1] as const) : [undefined]).entries())
      await compare.same(`yes ${index} to ${name}`, 200, approves(bench, one, {}, colleague), {
        door: door(n + index),
      });
  await bench.sync();
  for (const { name, one } of all) await reads(bench, `${name}, after its yes`, one);
  for (const [n, { name, of, steps, isEarly }] of all.entries()) {
    if (!isEarly) await told(bench, of, paid, { ...settled, when: at(1) });
    for (const [index, effect] of steps.entries()) {
      const isLast = index === steps.length - 1;
      const isTold = effect !== letGo && !isLast && (n + index) % 3 > 0;
      if (isTold) await told(bench, of, { effect });
      else {
        const ask = effect === letGo ? releases(bench, of) : waives(bench, of, effect);
        await compare.same(`${effect} of ${name}`, 200, ask, { door: door(n + index) });
      }
    }
  }
  await bench.sync();
  for (const { name, one } of all) {
    await reads(bench, `${name}, at its end`, one);
    await refunds(bench, name, { one }, 1);
    compare.note(name, (await count(bench, { one }, "completed")) === 1 ? null : "is not completed once");
  }
  await align(bench);
}

/** Two have to say yes, who are two people whatever accounts they use. */
export async function approvers(bench: Bench) {
  const { compare, databases } = bench;
  const [first, second, sameAccount, firstElsewhere, proposerElsewhere] = [0, 1, 2, 3, 4];
  const own = "Dual control requires an approver distinct from the proposer.";
  const twice = "Each required approval must come from a distinct operator.";
  const dual = (name: string) => begin(bench, name, terms("split"), reserved);
  const approved = async (name: string, of: Of, wanted: number) => {
    const found = await count(bench, of, "approved");
    compare.note(name, found === wanted ? null : `is stored ${found} times`);
    await refunds(bench, name, of, wanted === 2 ? 1 : 0);
  };
  const forget = async ({ one }: Of) => {
    for (const side of sides)
      await databases.on(side, context).query(
        `UPDATE event_store_events
          SET payload = payload #- '{workflow,proposedByUserId}' #- '{approval,approvedByUserId}'
          WHERE stream_id = $1`,
        [streamOf(one)],
      );
  };
  for (const [n, door] of doors.entries()) {
    const other = doors[1 - n]!;
    const says200 = (name: string, ask: Ask, at = door) => compare.same(`${name}, ${door}`, 200, ask, { door: at });
    const no = (name: string, message: string, ask: Ask, at = door) =>
      refused(bench, `${name}, ${door}`, 400, message, ask, at);

    // The page offers every operator the same key.
    const same = { idempotencyKey: key() };
    const shared = await dual(`one for two of an account, ${door}`);
    await says200("a colleague of the proposer", approves(bench, shared.one, same, sameAccount));
    await approved(`a colleague of the proposer, ${door}`, shared, 1);
    await says200("the same yes again", approves(bench, shared.one, same, sameAccount), other);
    await approved(`the same yes again, ${door}`, shared, 1);
    await says200("somebody else with the same key", approves(bench, shared.one, same, second), other);
    await approved(`somebody else with the same key, ${door}`, shared, 2);
    const colleagues = await dual(`one for two of another account, ${door}`);
    await says200("the first of an account", approves(bench, colleagues.one, same, firstElsewhere));
    await says200("the second of it", approves(bench, colleagues.one, same, second), other);
    await approved(`two of an account, ${door}`, colleagues, 2);

    const once = await dual(`one for the same person, ${door}`);
    await no("the proposer in another account", own, approves(bench, once.one, {}, proposerElsewhere));
    await says200("somebody", approves(bench, once.one, same, first));
    for (const more of [same, {}])
      await no("the same person in another account", twice, approves(bench, once.one, more, firstElsewhere), other);
    await approved(`the same person, ${door}`, once, 1);

    // Before the person was kept, only the account was.
    const old = await dual(`one from before, ${door}`);
    await forget(old);
    await no("a colleague of an old proposal", own, approves(bench, old.one, {}, sameAccount));
    await says200("somebody of another account", approves(bench, old.one, {}, proposerElsewhere));
    await forget(old);
    await no("a colleague of an old yes", twice, approves(bench, old.one, {}, first), other);
    await says200("one of a third account", approves(bench, old.one, {}, firstElsewhere), other);
    await approved(`one from before, ${door}`, old, 2);
  }
  await bench.sync();
}

/** What cannot be done about a remedy, now or at all. */
export async function stepRefusals(bench: Bench) {
  const { compare } = bench;
  const none = await decided(bench);
  const nobodys = { typescript: id("rmd", 7), native: id("rmd", 7) };
  const without: Of = { one: none, remedy: nobodys, coverage: { typescript: null, native: null } };
  const quiet: Of = { ...without, one: placed.quiet };
  const [asked, uncovered, dual, wrong, open, broken] = [
    await begin(bench, "one that waits", terms("platform-funded")),
    await begin(bench, "one that is not covered", terms("platform-funded"), failed(reserved, "failed-terminal")),
    await begin(bench, "one of both", terms("split"), reserved),
    await begin(bench, "one that is wrong", terms()),
    await started(bench, "one that support holds", { refundTrigger: letGo }),
    await started(bench, "one that failed", {}, failed(paid)),
  ];
  const late = await proposed(bench, "one that runs out", await decided(bench), terms("platform-funded"));
  await told(bench, late, reserved);
  await runsOut(bench, late);
  await compare.same("the first yes of two", 200, approves(bench, dual.one, {}, 0));
  await compare.same("a correction", 200, corrects(bench, wrong.one));
  await bench.sync();

  type Refusal = readonly [name: string, message: string, ask: AskOf];
  const yes = (more: Line) => approves(bench, dual.one, more, 1);
  const pending = (status: string) =>
    `A remedy can only be approved while its workflow is approval-pending; this workflow is ${status}.`;
  const approvals: readonly Refusal[] = [
    ["nobody's", notFound, approves(bench, caseId(999_999))],
    ["none", "A remedy must be proposed before approval.", approves(bench, none)],
    ["one too early", "Protection coverage must be reserved before approval.", approves(bench, asked.one)],
    ["one without cover", "Protection coverage was rejected: parity.", approves(bench, uncovered.one)],
    ["one too late", "Protection coverage reservation expired before approval.", approves(bench, late.one)],
    ["one's own", "Dual control requires an approver distinct from the proposer.", approves(bench, dual.one)],
    ["one again", "Each required approval must come from a distinct operator.", approves(bench, dual.one, {}, 0)],
    ["one that is wrong", pending("correction-requested"), approves(bench, wrong.one)],
    ["one that goes on", pending("authorized"), approves(bench, open.one)],
    ["one for no reason", "Approval requires a structured reason.", yes({ reasonCode: " " })],
    ["one without words", "Approval requires a rationale.", yes({ rationale: null })],
    ["one without evidence", noEvidence, yes({ evidenceReferences: null })],
    ["one with much evidence", muchEvidence, yes({ evidenceReferences: "a\n".repeat(21) })],
  ];
  const again = (more: Line) => retries(bench, broken, refund, more);
  const notFailed = "Only a retryable failed effect can be retried.";
  const retried: readonly Refusal[] = [
    ["none", "A remedy must be authorized before an effect can be retried.", retries(bench, without, refund)],
    ["nobody's", unopened, retries(bench, quiet, refund)],
    ["another", "Retry belongs to a different remedy.", retries(bench, { ...broken, remedy: nobodys }, refund)],
    ["nothing", "Unknown remedy effect: refund", retries(bench, broken, "refund")],
    ["what waits", notFailed, retries(bench, broken, settled.effect)],
    ["what nobody asked for", notFailed, retries(bench, broken, letGo)],
    ["one for no reason", "Retry requires a structured reason.", again({ reasonCode: "" })],
    ["one without words", "Retry requires a rationale.", again({ rationale: "" })],
  ];
  const corrected = (more: Line) => corrects(bench, asked.one, more);
  const corrections: readonly Refusal[] = [
    ["none", "A remedy must be proposed before requesting a correction.", corrects(bench, none)],
    ["nobody's", unopened, corrects(bench, placed.quiet)],
    [
      "one without evidence",
      "Correction request requires evidence references.",
      corrected({ evidenceReferences: [" "] }),
    ],
    ["one for no reason", "Correction requires a structured reason.", corrected({ reasonCode: "" })],
    ["one without words", "Correction requires a rationale.", corrected({ rationale: "" })],
  ];
  const lets = (more: Line) => releases(bench, open, more);
  const released: readonly Refusal[] = [
    [
      "the refund itself",
      "Owning-context effects must arrive as correlated facts; operators may only record an operator release.",
      lets({ effect: refund }),
    ],
    ["one soon", "Remedy effect must record a timestamp.", lets({ occurredAt: "soon" })],
    ["one for no reason", "Remedy effect reason code is required.", lets({ reasonCode: " " })],
    ["nobody's", unopened, releases(bench, quiet)],
    ["another", "Remedy effect belongs to a different remedy.", releases(bench, { ...open, remedy: nobodys })],
    ["one nobody waits for", "Remedy effect is not required by the authorized policy.", releases(bench, broken)],
  ];
  const drops = (more: Line) => waives(bench, open, letGo, more);
  const waived: readonly Refusal[] = [
    ["nobody's", notFound, waives(bench, { ...without, one: caseId(999_999) }, letGo)],
    ["none", "A remedy must be authorized before an effect can be overridden.", waives(bench, without, letGo)],
    ["another", "Remedy override belongs to a different remedy.", waives(bench, { ...open, remedy: nobodys }, letGo)],
    ["nothing", "Unknown remedy effect: release", waives(bench, open, "release")],
    ...[...financial, refund].map((effect): Refusal => {
      const message = `The ${effect} effect requires an owning-context fact and cannot be waived.`;
      return [effect, message, waives(bench, open, effect)];
    }),
    ["one with an empty line", "Evidence reference cannot be empty.", drops({ evidenceReferences: "a\n" })],
    ["one without evidence", "Remedy override requires an evidence reference.", drops({ evidenceReferences: [] })],
    ["one for no reason", "Remedy override requires a structured reason.", drops({ reasonCode: "" })],
    ["one without words", "Remedy override requires a rationale.", drops({ rationale: "" })],
    [
      "what nobody asked for",
      "Remedy effect is not required by the authorized policy.",
      waives(bench, open, "facility-intake"),
    ],
  ];

  type Sends = (body: unknown) => AskOf;
  const approving: Sends = (body) => staff(bench, asked.one, "remedy-proposals/approve", body);
  const correcting: Sends = (body) => staff(bench, asked.one, "remedy-corrections", body);
  await nothing(bench, "what cannot be done about a remedy", async () => {
    for (const [step, refusals, most, first, sends] of [
      ["a yes to", approvals, 200, "reasonCode", approving],
      ["a correction of", corrections, 200, "reasonCode", correcting],
      ["a release of", released, 200, "effect", (body) => toRemedy(bench, open, "", body)],
      ["a retry of", retried, 512, "reasonCode", (body) => toRemedy(bench, broken, `/${refund}/retry`, body)],
      ["a waiver of", waived, 512, "reasonCode", (body) => toRemedy(bench, open, `/${letGo}/override`, body)],
    ] as readonly (readonly [string, readonly Refusal[], number, string, Sends])[]) {
      for (const [name, message, ask] of refusals)
        for (const door of doors) await refused(bench, `${step} ${name}, ${door}`, 400, message, ask, door);
      for (const [name, message, more] of keysNobodyMakes(most))
        await refused(bench, `${step} one with ${name}`, 400, message, sends(says({ effect: letGo, ...more })));
      for (const body of [undefined, "", "{"]) await compare.same(`${step} no JSON: ${body}`, 500, sends(body));
      const nothing = `Cannot read properties of null (reading '${first}')`;
      await refused(bench, `${step} null`, 400, nothing, sends("null"));
      const noText = says({ effect: letGo, reasonCode: odd });
      await each(bench, `${step} one without a text`, 400, 400, sends(noText));
    }
    for (const remedy of ["rem_1", "%20", "RMD_1"]) {
      const other: Of = { ...open, remedy: { typescript: remedy, native: remedy } };
      for (const [step, ask] of [
        ["a release", releases(bench, other)],
        ["a retry", retries(bench, other, refund)],
        ["a waiver", waives(bench, other, letGo)],
      ] as const)
        await refused(bench, `${step} of ${remedy}`, 400, "remedyId must start with rmd_.", ask);
    }
  });
  await align(bench);
}

/** The refund of a return, which support lets go where no remedy pays for it. */
export async function returns(bench: Bench) {
  const { compare } = bench;
  const disputed: Then = () => [
    "return-condition-disputed",
    {
      orderId: id("ord", 1),
      disputedAt: at(1),
      reason: caseWords,
      disputedByAccountId: accounts.stranger,
    },
  ];
  const release = (one: string) => staff(bench, one, "return-refund/release");
  const noReturn = "This case has no pending return refund for support to release.";
  const withRemedy = "The refund of this case goes with its platform remedy.";
  const [away, plain, pays, held] = [
    await decided(bench),
    await begun(bench, {}, () => resolved("full-refund")),
    await decided(bench, delivered),
    await decided(bench, delivered),
  ];
  await proposed(bench, "a remedy of a return", pays, terms());
  const unseen = "A remedy must be proposed before approval.";
  await refused(bench, "a yes before the page has its proposal", 400, unseen, approves(bench, pays));
  await bench.sync();
  const covered = await proposed(bench, "a covered remedy of a return", held, terms("platform-funded"));
  await nothing(bench, "refunds of returns that wait", async () => {
    for (const door of doors)
      for (const [name, message, one] of [
        ["nobody's", notFound, caseId(999_999)],
        ["one of a page without events", unopened, placed.quiet],
        ["one that did not arrive", noReturn, away],
        ["one that is no return", noReturn, plain],
        ["one beside a proposal", withRemedy, pays],
        ["one whose cover is not reserved", withRemedy, held],
      ] as const)
        await refused(bench, `the refund of ${name}, ${door}`, 400, message, release(one), door);
    await compare.same("the refund of a zero", 400, release("sup%00"), { relayed: true });
  });
  await compare.same("the yes to a remedy of a return", 200, approves(bench, pays));
  await refused(bench, "the refund beside a remedy", 400, withRemedy, release(pays));
  await refunds(bench, "a return with a remedy", { one: pays }, 1);

  // Nobody can say yes any more, so the return is refunded after all.
  await runsOut(bench, covered);
  for (const [n, door] of doors.entries()) {
    const one = n === 0 ? held : await decided(bench, delivered, disputed);
    const { native } = await compare.same(`the refund of a return, ${door}`, 200, release(one), { door });
    const status = () => native.json<Line>().status;
    expected(bench, `the refund of a return, ${door}`, native, status, "return-refund-released");
    for (const there of doors)
      await refused(bench, `the refund of a return again, ${there}`, 400, noReturn, release(one), there);
    await bench.sync();
    await reads(bench, `a return that was refunded, ${door}`, one);
  }
  await align(bench);
}

const launch = {
  eligibleReasonCodes: ["customer-protection"],
  maximumAmountByCapability: { propose: "1000", approve: 250, approveElevated: " 5000.0 " },
  maximumPercentageByCapability: { propose: 100, approve: "100", approveElevated: 100 },
  splitFundingAllowed: true,
  returnRequiredAtOrAboveAmount: "500.00",
  allowableRefundTriggers: ["immediate", " operator-release "],
  dualControlAtOrAboveAmount: "500.00",
  splitFundingRequiresDualControl: true,
  reservationExpiryHours: 24,
  returnExceptionReasonCodes: ["lost-return", 7],
  escalationReasonCodes: ["policy-exception"],
};
/** Remedies are held to the policy that is in force when each step is taken. */
export async function policies(bench: Bench) {
  const { compare, databases } = bench;
  const documentId = id("pol", 70);
  const everywhere = async (write: (db: ReturnType<typeof databases.on>) => Promise<unknown>) => {
    for (const side of sides) await write(databases.on(side, context));
    await forgotten();
  };
  const set = (value: unknown) =>
    everywhere((db) =>
      db.query("UPDATE platform_policy_documents SET value = $2 WHERE document_id = $1", [
        documentId,
        JSON.stringify(value),
      ]),
    );
  const [byAmount, byPercentage] = ["maximumAmountByCapability", "maximumPercentageByCapability"] as const;
  const most = (name: typeof byAmount | typeof byPercentage, value: unknown): Line => ({
    [name]: { ...launch[name], approveElevated: value },
  });
  const [one, much, waiting] = [
    await decided(bench),
    await begun(bench, {}, onReturn("600.00")),
    await begin(bench, "one before the policy", terms()),
  ];
  const least = "must contain at least one value.";
  const noAmount = "must be a non-negative decimal amount with at most two decimals.";
  const noHours = "Reservation expiry must be a whole number of hours between 1 and 168.";
  const tooMuch = "Remedy amount exceeds the approveElevated amount limit.";
  const share = "Remedy amount exceeds the approveElevated percentage limit.";
  await everywhere((db) => insert(db, "platform_policy_documents", document(documentId, keys.remedies, launch)));
  try {
    await nothing(bench, "remedies by a policy that forbids them", async () => {
      for (const [name, message, value] of [
        ["a list", "Platform remedy policy must be an object.", []],
        ["nothing for amounts", "Maximum amount by capability must be an object.", { ...launch, [byAmount]: null }],
        ["no trigger", `Allowable refund triggers ${least}`, { ...launch, allowableRefundTriggers: [] }],
        [
          "a trigger nobody knows",
          "Allowable refund triggers contain an unknown trigger.",
          { ...launch, allowableRefundTriggers: ["later"] },
        ],
        [
          "an empty reason",
          "Eligible reason codes cannot contain empty values.",
          { ...launch, eligibleReasonCodes: [" "] },
        ],
        ["parts of a cent", `Elevated approver maximum amount ${noAmount}`, { ...launch, ...most(byAmount, "1.001") }],
        [
          "more than all of it",
          "Elevated approver maximum percentage must be between 0 and 100.",
          { ...launch, ...most(byPercentage, 100.5) },
        ],
        ["half an hour", noHours, { ...launch, reservationExpiryHours: 0.5 }],
        ["no number of hours", noHours, { ...launch, reservationExpiryHours: "a day" }],
        ["a cent less", tooMuch, { ...launch, ...most(byAmount, "39.99") }],
        ["a little less", share, { ...launch, ...most(byPercentage, 99.99) }],
      ] as const) {
        await set(value);
        await refused(bench, `a look by a policy of ${name}`, 400, message, previews(bench, one, terms()));
        await refused(bench, `a proposal by a policy of ${name}`, 400, message, proposes(bench, one, terms()), "back");
        await refused(bench, `a yes by a policy of ${name}`, 400, message, approves(bench, waiting.one));
      }
      await set({ ...launch, splitFundingAllowed: "true" });
      const noSplit = "Split funding is not allowed by the active policy.";
      await refused(bench, "both by a policy without", 400, noSplit, proposes(bench, one, terms("split")));
      await set(launch);
      const noTrigger = "The selected refund trigger is not allowed by the active policy.";
      const later = terms("seller-funded", { refundTrigger: "delivered" });
      await refused(bench, "a trigger the policy leaves out", 400, noTrigger, proposes(bench, one, later));
    });

    for (const [name, value, body, approvals] of [
      ["the same", launch, terms("split"), 2],
      ["one yes for both", { ...launch, splitFundingRequiresDualControl: false }, terms("split"), 1],
      ["two for any", { ...launch, dualControlAtOrAboveAmount: 40 }, terms(), 2],
      ["four hours", { ...launch, reservationExpiryHours: "0x4" }, terms("platform-funded"), 1],
      [
        "a return for any",
        { ...launch, returnRequiredAtOrAboveAmount: "40" },
        terms("platform-funded", { returnExceptionReasonCode: "7" }),
        1,
      ],
      ["a yes for small amounts", { ...launch, [byAmount]: { ...launch[byAmount], approve: 0 } }, terms(), 1],
    ] as const) {
      await set(value);
      const { native } = await compare.same(`a look by a policy of ${name}`, 200, previews(bench, one, body));
      const asked = () => native.json<Line>().requiredApprovalCount;
      expected(bench, `a look by a policy of ${name}`, native, asked, approvals);
      const of = await proposed(bench, `a proposal by a policy of ${name}`, await decided(bench), body);
      if (of.coverage.native !== null) await told(bench, of, reserved);
      await bench.sync();
      // What was proposed keeps what was asked of it then.
      await set(launch);
      for (const colleague of approvals === 2 ? ([0, 1] as const) : ([0] as const))
        await compare.same(`yes ${colleague} by a policy of ${name}`, 200, approves(bench, of.one, {}, colleague));
      await refunds(bench, `a policy of ${name}`, of, 1);
    }
    await compare.same("the yes once the policy allows it", 200, approves(bench, waiting.one));
    const kept = terms("seller-funded", { returnExceptionReasonCode: "lost-return" }, 600);
    await compare.same("much by the policy", 200, previews(bench, much, kept));
  } finally {
    await everywhere((db) => db.query("DELETE FROM platform_policy_documents WHERE document_id = $1", [documentId]));
  }
  await bench.sync();
  await align(bench);
}

/** What the native side is asked. */
const native = (ask: AskOf) => (typeof ask === "function" ? ask("native") : ask);
/** What was done at one host is known at the other, before and after the page has it, and is done once. */
export async function across(bench: Bench) {
  const { compare } = bench;
  for (const [n, here] of doors.entries()) {
    const there = doors[1 - n]!;
    const open = { refundTrigger: letGo };
    const dual = await begin(bench, "one of two", terms("split"), reserved);
    const [asked, goesOn, ends, broken] = [
      await begin(bench, "one that is asked", terms()),
      await started(bench, "one that goes on", open),
      await started(bench, "one that ends", open, paid, settled),
      await started(bench, "one that broke", {}, failed(paid)),
    ];
    const fresh = await decided(bench);
    const body = terms("platform-funded");
    for (const [name, one, status, ask] of [
      ["a proposal", fresh, "reservation-pending", proposes(bench, fresh, body)],
      ["a yes", asked.one, "remedy-in-progress", approves(bench, asked.one)],
      ["the first yes", dual.one, "approval-pending", approves(bench, dual.one, {}, 0)],
      ["the second yes", dual.one, "remedy-in-progress", approves(bench, dual.one, {}, 1)],
      ["a retry", broken.one, "retry-requested", retries(bench, broken, refund)],
      ["a correction", goesOn.one, "correction-requested", corrects(bench, goesOn.one)],
      [
        "a release",
        goesOn.one,
        "effect-recorded",
        releases(bench, goesOn, { occurredAt: "2026-12-20T10:00:07.5+05:30" }),
      ],
      ["the last step", ends.one, "effect-waived", waives(bench, ends, letGo)],
    ] as readonly (readonly [string, string, string, AskOf])[]) {
      const title = `${name}, ${here}`;
      const { native } = await compare.same(title, 200, ask, { door: here });
      const became = () => [native.json<Line>().id, native.json<Line>().status];
      expected(bench, title, native, became, [one, status]);
      const before = await stored(bench);
      for (const when of ["again", "again once its page has it"]) {
        for (const door of [there, here]) await compare.same(`${title}, ${when}, ${door}`, 200, ask, { door });
        await bench.sync();
      }
      compare.note(title, (await stored(bench)) === before ? null : "is stored twice");
      await reads(bench, `the request after ${title}`, one);
    }
    for (const [name, of, wanted] of [
      ["one that is asked", asked, 1],
      ["one of two", dual, 1],
      ["one that goes on", goesOn, 1],
      ["one that ends", ends, 1],
    ] as const)
      await refunds(bench, `${name}, ${here}`, of, wanted);
    compare.note(
      `one that ends, ${here}`,
      (await count(bench, ends, "completed")) === 1 ? null : "is not completed once",
    );
  }
  await align(bench);
}

/** What is told of a remedy before it is there, of another one, at one moment, or by nobody. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  const open = { refundTrigger: letGo };
  for (const [n, door] of doors.entries()) {
    const there = doors[1 - n]!;
    const of = await begin(bench, `one that is released early, ${door}`, terms("seller-funded", open));
    const other: Of = { ...of, remedy: { typescript: id("rmd", 7), native: id("rmd", 7) } };
    await compare.same(`a release of another, ${door}`, 200, releases(bench, other), { door });
    const early = releases(bench, of);
    if (n === 1) await compare.same(`a release before the yes, ${door}`, 200, early, { door });
    await bench.sync();
    await compare.same(`the yes after a release, ${there}`, 200, approves(bench, of.one), { door: there });
    await refunds(bench, `a yes after a release, ${door}`, of, n);
    await compare.same(`the release, ${door}`, 200, early, { door });
    await refunds(bench, `the release after the yes, ${door}`, of, 1);
    await bench.sync();
    await reads(bench, `one that was released early, ${door}`, of.one);
  }

  // Two facts of one moment are told apart by their names, and the later one counts.
  const moment = at(1);
  for (const [name, source, retried] of [
    ["before", "a-fact", 400],
    ["after", "Z-fact", 200],
  ] as const) {
    const of = await started(bench, `one that broke ${name} it was paid`);
    await told(bench, of, { ...paid, source: `m-fact-${name}`, when: moment });
    await told(bench, of, { ...failed(paid), source: `${source}-${name}`, when: moment });
    await compare.same(`a retry of what broke ${name} it was paid`, retried, retries(bench, of, refund));
  }
  const of = await started(bench, "one with a name in other letters", open);
  await told(bench, of, { effect: letGo, source: "é", when: moment });
  await nothing(bench, "a release beside a name in other letters", async () => {
    const ask = native(releases(bench, of, { occurredAt: moment }));
    await compare.alone("a release beside a name in other letters", "native", ask, "front", 500);
  });
  await bench.sync();

  const parked = await begin(bench, "one with a history no host wrote", terms());
  await tell(bench, parked.one, [["parked"]], 3);
  for (const [name, ask] of [
    ["a yes", approves(bench, parked.one)],
    ["a correction", corrects(bench, parked.one)],
    ["a release", releases(bench, parked)],
    ["a refund", staff(bench, parked.one, "return-refund/release")],
  ] as const)
    await each(bench, `${name} after a history no host wrote`, 400, 500, ask);
  await align(bench);
}

/** Somebody else has the request, for as long as it takes. */
export async function heldUp(bench: Bench) {
  const behind = "Expected stream version does not match current version.";
  const one = await decided(bench);
  const asked = await begin(bench, "one that is held up", terms());
  const open = await started(bench, "one that is held up later", { refundTrigger: letGo });
  for (const [name, target, version, ask] of [
    ["a proposal", one, 2, proposes(bench, one, terms("platform-funded"))],
    ["a yes", asked.one, 3, approves(bench, asked.one)],
    ["a release", open.one, 5, releases(bench, open)],
  ] as const) {
    await during(bench, beside(bench, target, version), () =>
      refused(bench, `${name} behind somebody else`, 400, behind, ask),
    );
    await bench.compare.same(`${name} after somebody else`, 200, ask);
  }
  await refunds(bench, "a yes after somebody else", asked, 1);
  await refunds(bench, "a release after somebody else", open, 1);
  await bench.sync();
}

/** The host dies before or while it is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const ends = [paid, settled];
  for (const [name, make, on, isPaid] of [
    [
      "a proposal",
      async () => {
        const one = await decided(bench);
        return [{ one }, proposes(bench, one, terms("split"))];
      },
      ["proposed", "coverage"],
      0,
    ],
    [
      "a yes to all of it",
      async () => {
        const of = await begin(bench, "one that ends with a yes", terms(), ...ends);
        return [of, approves(bench, of.one)];
      },
      ["approved", "authorized", "released", "completed"],
      1,
    ],
    [
      "a release",
      async () => {
        const of = await started(bench, "one that ends with a release", { refundTrigger: letGo }, ...ends);
        return [of, releases(bench, of)];
      },
      ["recorded", "released", "completed"],
      1,
    ],
    [
      "a waiver",
      async () => {
        const of = await started(bench, "one that ends with a waiver", { refundTrigger: "delivered" }, ...ends);
        return [of, waives(bench, of, "return-delivered")];
      },
      ["waived", "released", "completed"],
      1,
    ],
  ] as readonly (readonly [
    string,
    () => Promise<readonly [Pick<Of, "one">, AskOf]>,
    readonly (keyof typeof kinds)[],
    number,
  ])[]) {
    const again = async (when: string, of: Pick<Of, "one">, ask: AskOf) => {
      const before = await stored(bench);
      for (const door of doors) await compare.same(`${name} ${when}, ${door}`, 200, ask, { door });
      compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
      // Others told of their effects by events of the same kind as a release.
      for (const kind of on.filter((kind) => kind !== "recorded"))
        compare.note(`${name} ${when}`, (await count(bench, of, kind)) === 1 ? null : `has another ${kind}`);
      await refunds(bench, `${name} ${when}`, of, isPaid);
    };
    for (const [index, kind] of on.entries())
      for (const death of deaths(kinds[kind])) {
        const [when, , isStored] = death;
        // The commit is the same for all of them.
        if (isStored && index > 0) continue;
        const [of, ask] = await make();
        await dies(bench, death, ask, 400);
        if (!isStored) {
          await refunds(bench, `${name} that died at ${when} ${index}`, of, 0);
          await compare.same(`${name} after a death at ${when} ${index}`, 200, ask);
        }
        await again(`once more after a death at ${when} ${index}`, of, ask);
      }
  }
  const of = await begin(bench, "one whose operator leaves", terms(), ...ends);
  const ask = approves(bench, of.one);
  await leaves(bench, deaths(kinds.approved)[0][1], ask, 4);
  await compare.same("the yes of one who left, again", 200, ask);
  await refunds(bench, "the yes of one who left", of, 1);
  await bench.sync();
}

/** Many at once, half of them at either host: whatever comes first, money moves once. */
export async function races(bench: Bench) {
  const { compare } = bench;
  // Those who lose a race use up positions, so from the first race on an answer names another one at either side.
  const says200 = async (name: string, ask: Ask) => {
    for (const side of sides) await compare.alone(name, side, ask, "front", 200);
  };
  const ready = async (body: Line, ...given: readonly Fact[]) => {
    const one = await decided(bench);
    await says200("a proposal before a race", proposes(bench, one, body));
    const of = await found(bench, one);
    if (given.length > 0) await told(bench, of, ...given);
    await bench.sync();
    return of;
  };
  const same = await ready(terms());
  const yes = approves(bench, same.one);
  await crowd(
    bench,
    "one yes many times",
    [200, 400],
    times(() => yes),
    () => 3,
  );
  await refunds(bench, "one yes many times", same, 1);

  const one = await decided(bench);
  const proposal = proposes(bench, one, terms("split"));
  await crowd(
    bench,
    "one proposal many times",
    [200, 400],
    times(() => proposal),
    () => 2,
  );
  const another = await decided(bench);
  await crowd(
    bench,
    "many proposals",
    [200, 400],
    times(() => proposes(bench, another, terms())),
    () => 1,
  );

  const alone = async (name: string, asks: readonly Ask[]) => {
    const answers = await Promise.all(asks.map((ask, n) => compare.alone(name, "native", ask, doors[n % 2]!)));
    const others = answers.filter(({ status }) => status !== 200 && status !== 400).length;
    compare.note(name, others === 0 ? null : `is answered otherwise ${others} times`);
  };
  for (let round = 0; round < 4; round += 1) {
    // Two have to say yes, and each says it many times.
    const dual = await ready(terms("split"), reserved);
    const both = ([0, 1] as const).map((colleague) => approves(bench, dual.one, {}, colleague));
    await alone(
      "the yes of two",
      times((n) => both[n % 3 === 0 ? 0 : 1]!),
    );
    // Whoever was behind says it again.
    for (const ask of both) await compare.alone("the yes of two, again", "native", ask, "front", 200);
    const approved = await count(bench, dual, "approved");
    compare.note("the yes of two", approved === 2 ? null : `is stored ${approved} times`);
    await refunds(bench, "the yes of two", dual, 1);

    // A correction stops what nobody has started, and nothing else.
    const wrong = await ready(terms());
    const [good, bad] = [approves(bench, wrong.one), corrects(bench, wrong.one)];
    await alone(
      "a yes and a correction",
      times((n) => (n % 2 ? good : bad)),
    );
    const [starts, refunded] = [await count(bench, wrong, "authorized"), await count(bench, wrong, "released")];
    compare.note("a yes and a correction", starts <= 1 && refunded === starts ? null : "refund twice or for nothing");

    // Either lets the refund go, and it goes once.
    const open = await ready(terms("seller-funded", { refundTrigger: letGo }));
    await says200("a yes before a race", approves(bench, open.one));
    await bench.sync();
    const ways = [releases(bench, open), waives(bench, open, letGo)].map(native);
    await alone(
      "a release and a waiver",
      times((n) => ways[n % 2]!),
    );
    for (const ask of ways) await compare.alone("a release and a waiver, again", "native", ask, "front", 200);
    await refunds(bench, "a release and a waiver", open, 1);
  }
  await bench.sync();
  await gaps(bench);
}
