import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import type { Ask } from "./compare";
import { expected } from "./payments-reads";
import { caseId, caseWords, flows, placed } from "./platform-operations-case-fixtures";
import { align, crowd, dies, leaves, stored } from "./platform-operations-feedback";
import { operator, paths } from "./platform-operations-reads";
import {
  at,
  attempt,
  begins,
  begun,
  beside,
  cancelled,
  closed,
  doors,
  during,
  each,
  looks,
  members,
  nothing,
  refused,
  signed,
  staff,
  tell,
  tries,
  type Data,
  type Line,
  type Of,
} from "./platform-operations-support-steps";
import { hour } from "./times";
import { deaths, times } from "./writes";

const kinds = [
  "buyer-attestation",
  "seller-attestation",
  "seller-condition-attestation",
  "tracking-status",
  "tracking-number",
  "delivery-confirmation",
  "return-delivery-confirmation",
  "photo",
  "unboxing-photo",
  "return-discrepancy-photo",
  "condition-notes",
  "missing-quantity",
  "authenticity-notes",
  "return-reason",
  "carrier-claim",
  "refund-reference",
  "payment-error",
  "support-note",
] as const;
const [, , looked] = kinds;
const back = "return-delivery-confirmation";
const says = (evidenceType: string, more: Line = {}): Line => ({ evidenceType, summary: caseWords, ...more });
const note = says("support-note");
const hashOf = ({ submittedByRole = null, evidenceType, summary, occurredAt = null }: Line) =>
  signed("submit-evidence", { submittedByRole, evidenceType, summary, occurredAt, attachments: [] });
/** Evidence of a buyer or a seller. */
const sent = (bench: Bench, one: string, body: Line, more: Of = {}): Ask =>
  tries(bench, one, { path: "evidence", caller: "owner", body, hash: hashOf(body), ...more });
const item = (evidenceTypes: readonly string[], more: Data = {}): Data => ({
  key: evidenceTypes.join("-"),
  label: caseWords,
  ownerRole: "buyer",
  evidenceTypes,
  required: true,
  satisfiedAt: null,
  ...more,
});

/** Every kind of evidence for every kind of request, of its parties and of support. */
export async function everyKind(bench: Bench) {
  const { compare, at: ask } = bench;
  const { native } = await compare.same("what each kind of request takes", 200, ask(`${paths.cases}/flows`, "owner"));
  type Flows = Readonly<{ items: readonly Readonly<{ flowType: string; allowedEvidenceTypes: readonly string[] }>[] }>;
  const { items } = native.json<Flows>();
  const returned = "return-request";
  for (const flowType of flows) {
    const takes = items.find((flow) => flow.flowType === flowType)!.allowedEvidenceTypes;
    const asks: (readonly [name: string, status: number, one: string, ask: Ask])[] = [];
    for (const [n, kind] of kinds.entries()) {
      const one = await begins(bench, {
        flowType,
        status: n % 3 === 2 ? "waiting-on-seller" : "waiting-on-buyer",
        priority: n % 5 === 0 ? "urgent" : "normal",
        ...(n % 4 === 1 && { sellerResponseDueAt: null }),
        checklist: [
          item([kind]),
          item([kind, "other"], { ownerRole: "seller" }),
          ...(n % 4 === 2 ? [item(["other"])] : []),
        ],
      });
      const isTaken = takes.includes(kind) && !(flowType === returned && kind.endsWith("photo"));
      const body = says(` ${kind} `, { occurredAt: n % 2 ? at(hour) : "" });
      const clean = { ...body, evidenceType: kind, occurredAt: body.occurredAt || null };
      const caller: CallerName = n % 4 === 0 ? "owner" : "stranger";
      const by = n % 2 ? staff(bench, one, "evidence", body) : sent(bench, one, body, { caller, hash: hashOf(clean) });
      asks.push([`${kind} for ${flowType}`, isTaken ? 200 : 400, one, by]);
    }
    await bench.sync();
    for (const [n, [name, status, , by]] of asks.entries()) {
      const door = doors[(n >> 1) % 2]!;
      await compare.same(`${name}, ${door}`, status, by, { door });
    }
    await bench.sync();
    for (const [name, , one] of asks)
      await compare.same(`the request after ${name}`, 200, ask(`${paths.cases}/${one}`, "owner"));
  }

  // A return that came back, which its seller has to look at.
  const one = await begun(bench, { flowType: returned });
  for (const [n, body] of [says(back), says(back), says(looked), says("condition-notes")].entries()) {
    const door = doors[n % 2]!;
    const by = n === 1 ? staff(bench, one, "evidence", body) : sent(bench, one, body, { caller: "stranger" });
    await compare.same(`the return, ${n}`, 200, by, { door });
    await bench.sync();
    await compare.same(`the return after ${n}`, 200, ask(`${paths.queue}/${one}`, operator));
  }
  await align(bench);
}

/** Evidence that nobody can send, and who may send none. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const one = await begun(bench, {});
  const [noText, noList] = ["invalid-participant-text", "invalid-participant-list"];
  const noInstant = "invalid-participant-instant";
  const noKind = "Support evidence type is not supported.";
  const notTaken = "This evidence type is not accepted for the support flow.";
  const over = "Closed support requests cannot accept evidence.";
  const ends = { closed: await begun(bench, {}, closed), cancelled: await begun(bench, {}, cancelled) };
  await nothing(bench, "evidence that is none", async () => {
    for (const [name, status, message, body, more] of [
      ["without a kind", 400, noText, { summary: "a" }, {}],
      ["of a kind nobody knows", 400, noKind, says("rumour"), {}],
      ["without words", 400, noText, says("photo", { summary: " " }), {}],
      ["with too many words", 400, noText, says("photo", { summary: "a".repeat(4_001) }), {}],
      ["of a day", 400, noInstant, says("photo", { occurredAt: "2026-12-30" }), {}],
      ["of a time without its thousandths", 400, noInstant, says("photo", { occurredAt: "2026-12-30T10:00:00Z" }), {}],
      ["of a day there is not", 400, noInstant, says("photo", { occurredAt: "2026-02-30T10:00:00.000Z" }), {}],
      ["of a time that is long", 400, noText, says("photo", { occurredAt: "2".repeat(31) }), {}],
      ["with files that are no list", 400, noList, says("photo", { attachments: "one" }), {}],
      ["with more", 400, "unknown-participant-field", says("photo", { more: 1 }), {}],
      ["with the hash of another", 400, "participant-hash-mismatch", note, { hash: hashOf(says("photo")) }],
      ["without a name", 400, "invalid-participant-attempt", note, { key: "" }],
      ["as the other party", 403, "participant-role-mismatch", { ...note, submittedByRole: "seller" }, {}],
      ["as nobody", 400, "invalid-participant-role", { ...note, submittedByRole: "nobody" }, {}],
      ["of a stranger to it", 403, "support-request-unavailable", note, { caller: "recovery" }],
      ["that is not taken", 400, notTaken, says("payment-error"), {}],
    ] as const satisfies readonly (readonly [string, number, string, Line, Of])[])
      await refused(bench, `evidence ${name}`, status, message, sent(bench, one, body, more));
    await refused(bench, "evidence of nothing", 403, "support-request-unavailable", sent(bench, caseId(999_999), note));
    for (const [name, ended] of Object.entries(ends)) {
      await refused(bench, `evidence for one that is ${name}`, 400, over, sent(bench, ended, note));
      await refused(bench, `support's for one that is ${name}`, 400, over, staff(bench, ended, "evidence", note));
    }
    const summary = "Support evidence must include a summary.";
    const time = "Support evidence occurrence time must be valid.";
    for (const [name, message, body] of [
      ["without words", summary, {}],
      ["with a blank", summary, { summary: " " }],
      ["of a kind nobody knows", noKind, { summary: "a", evidenceType: "rumour" }],
      ["of an empty kind", noKind, { summary: "a", evidenceType: "" }],
      ["of a time nobody knows", time, { summary: "a", occurredAt: "yesterday" }],
      ["that is not taken", notTaken, says("payment-error")],
    ] as const)
      await refused(bench, `support's evidence ${name}`, 400, message, staff(bench, one, "evidence", body));
    await refused(
      bench,
      "support's evidence for nothing",
      400,
      "Support request not found.",
      staff(bench, caseId(999_999), "evidence", note),
    );
    // Each host has words of its own for a body that is none.
    await each(bench, "evidence that is no JSON", 400, 400, sent(bench, one, note, { body: "{" }));
    for (const body of ["{", "null", "[]", '"a"'])
      await each(bench, `support's evidence ${body}`, 400, 400, staff(bench, one, "evidence", body));
  });
  for (const [name, body] of [
    ["words that are a number", { summary: 7 }],
    ["no kind, which is a note", { summary: "a", evidenceType: null }],
    ["a time that is a number", { summary: "a", occurredAt: 7 }],
    ["files that are no list", { summary: "a", attachments: "one", attachmentOperationId: null }],
  ] as const)
    await compare.same(`support's evidence with ${name}`, 200, staff(bench, one, "evidence", body));
  await everyCaller(bench, "support.manage", [["POST", `${paths.cases}/${caseId(999_999)}/evidence`, 400]]);
  await everyCaller(bench, "support.platform.manage", [["POST", `${paths.queue}/${caseId(999_999)}/evidence`, 400]]);
  await bench.sync();
}

/** What names files is for the TypeScript API, which has their store and keeps who asked for them. */
export async function files(bench: Bench) {
  const { compare } = bench;
  const one = await begun(bench, {});
  const named = { ...note, attachments: ["support-attachment:v1:sea_a:0:jpg"] };
  const uploaded = { ...note, attachmentOperationId: "parity" };
  const left = (name: string, status: number, ask: Ask) => compare.same(name, status, ask, { relayed: true });
  for (const [caller, status, asSupport] of [
    ["owner", 400, 403],
    ["stranger", 400, 403],
    ["recovery", 404, 403],
    ["nobody", 401, 401],
  ] as const) {
    await left(`files of ${caller}`, status, sent(bench, one, named, { caller }));
    const by = bench.at(`${paths.queue}/${one}/evidence`, caller, { method: "POST", body: named });
    await left(`files of ${caller} as support`, asSupport, by);
  }
  await left("files of support", 404, staff(bench, one, "evidence", named));
  await left("an upload", 400, sent(bench, one, uploaded));
  await left("an upload of support", 200, staff(bench, one, "evidence", uploaded));
  await bench.sync();
}

/** What was sent at one host is known at the other. */
export async function across(bench: Bench) {
  const { compare } = bench;
  for (const [n, here] of doors.entries()) {
    const there = doors[1 - n]!;
    const one = await begun(bench, { checklist: [item(["photo"])], status: "waiting-on-buyer" });
    const key = attempt();
    const body = says("photo", { submittedByRole: "buyer" });
    const ask = sent(bench, one, body, { key });
    const { native } = await compare.same(`evidence, ${here}`, 200, ask, { door: here });
    expected(bench, `evidence, ${here}`, native, () => native.json<Line>().status, "evidence-submitted");
    const before = await stored(bench);
    for (const door of [there, here]) {
      const { native: twice } = await compare.same(`evidence, ${here}, again, ${door}`, 200, ask, { door });
      expected(bench, `evidence, ${here}, again`, twice, () => members(twice), members(native));
    }
    const other = sent(bench, one, note, { key });
    await refused(bench, `other evidence, ${there}`, 409, "participant-attempt-conflict", other, there);
    compare.note(`evidence, ${here}`, (await stored(bench)) === before ? null : "is stored twice");
    const became = looks(bench, one, "submit-evidence", hashOf(body), key, "owner");
    await compare.same(`what became of evidence, ${here}`, 200, became);
    await bench.sync();
    await compare.same(`what became of evidence, ${here}, once its page has it`, 200, became);
    // Support has no name for it, so it is there as often as it was sent.
    for (const door of doors)
      await compare.same(`support's evidence, ${door}`, 200, staff(bench, one, "evidence", note), { door });
  }
  // A history no host wrote.
  const parked = await begun(bench, {});
  await tell(bench, parked, [["parked"]], 1);
  await refused(bench, "evidence after what nobody writes", 503, "history-invalid", sent(bench, parked, note));
  await each(bench, "support's evidence after it", 400, 500, staff(bench, parked, "evidence", note));
  await compare.same("evidence on a page without events", 403, sent(bench, placed.quiet, note));
  await compare.same("support's on a page without events", 400, staff(bench, placed.quiet, "evidence", note));
  await bench.sync();
}

const stores = [
  "support.support-request.evidence-submitted",
  "support.support-request.participant-attempt-recorded",
] as const;
/** Somebody else has the request, the host dies, a caller leaves, and many send at once. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const one = await begun(bench, {});
  const ask = sent(bench, one, note);
  const support = staff(bench, one, "evidence", note);
  await during(bench, beside(bench, one, 1), () =>
    refused(bench, "evidence behind somebody else", 409, "participant-concurrency-unknown", ask),
  );
  await during(bench, beside(bench, one, 2), () =>
    refused(
      bench,
      "support's behind somebody else",
      400,
      "Expected stream version does not match current version.",
      support,
    ),
  );
  await compare.same("the evidence that was behind", 200, ask);
  for (const [index, kind] of stores.entries())
    for (const death of deaths(kind)) {
      const [name, , isStored] = death;
      // The commit is the same for both.
      if (isStored && index > 0) continue;
      const sending = sent(bench, await begun(bench, {}), note);
      await dies(bench, death, sending, 503);
      for (const door of doors)
        await compare.same(`evidence after a death at ${name}, ${door}`, 200, sending, { door });
    }
  const left = sent(bench, await begun(bench, {}), note);
  await leaves(bench, deaths(stores[0])[0][1], left, stores.length);
  await compare.same("the evidence of one who left, again", 200, left);
  await bench.sync();
}

/** Many at once, half of them at either host: an attempt is there once. */
export async function races(bench: Bench) {
  const one = await begun(bench, {});
  const ask = sent(bench, one, note);
  await crowd(
    bench,
    "evidence many times",
    [200],
    times(() => ask),
    () => stores.length,
  );
  await crowd(
    bench,
    "much evidence",
    [200, 409],
    times(() => sent(bench, one, note)),
    (done) => done * stores.length,
  );
  await bench.sync();
}
