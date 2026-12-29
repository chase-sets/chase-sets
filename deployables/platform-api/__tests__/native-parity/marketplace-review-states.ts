import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import { everywhere } from "./marketplace-offer-changes";
import {
  align,
  answer,
  both,
  byOperator,
  change,
  context,
  idsOf,
  ordered,
  praise,
  refused,
  revealed,
  reviewOf,
  says,
  storing,
  submit,
  taken,
  tell,
  tellReview,
  thanks,
  then,
  type Told,
} from "./marketplace-review-told";
import { review, reviews } from "./marketplace-reviews";
import type { Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";

const { owner } = accounts;
const directions = ["buyer-to-seller", "seller-to-buyer"] as const;
const [buying, selling] = directions;

/** What support said of an order: a request, whether it is open, and the directions it holds. */
type Hold = readonly [request: string, status: "open" | "resolved" | "cancelled", held: readonly string[]];
const holds = (order: string, told: readonly Hold[]) =>
  told.map(([supportRequestId, requestStatus, requestDirections]) => {
    const isOpen = requestStatus === "open";
    const payload = {
      orderId: order,
      supportRequestId,
      requestStatus,
      requestDirections,
      lifecycleAt: then,
      activeSupportRequestIds: isOpen ? [supportRequestId] : [],
      heldDirections: isOpen ? requestDirections : [],
      holdStartedAt: isOpen ? then : null,
    };
    return [`marketplace.review-hold.${isOpen ? "placed" : "released"}`, payload] as const;
  });

const included = { scoringDisposition: "included", reasonCode: "normal-completion" };
const contextOnly = (reasonCode: string) => ({ scoringDisposition: "context-only", reasonCode });
/** What support said the reviews of an order count for. */
const scored = (order: string, more: Row) =>
  [
    "marketplace.review-scoring.disposition-projected.v1",
    {
      factSchemaVersion: 1,
      orderId: order,
      policyVersion: "resolution-aware-v1",
      supportFacts: [],
      sourceFactVersions: [],
      buyerToSeller: included,
      sellerToBuyer: included,
      operationalSignal: null,
      projectedAt: then,
      ...more,
    },
  ] as const;
const fact = (supportRequestId: string, sourceStreamVersion: number, status: string) => ({
  supportRequestId,
  sourceStreamVersion,
  status,
  responsibility: null,
  resolutionType: null,
  lifecycleAt: then,
});

const held: readonly (readonly [name: string, told: readonly Hold[], may: readonly [boolean, boolean]])[] = [
  ["held for the buyer", [["psr_1", "open", [buying]]], [false, true]],
  ["held for the seller", [["psr_1", "open", [selling]]], [true, false]],
  ["held for both", [["psr_1", "open", directions]], [false, false]],
  [
    "held no longer",
    [
      ["psr_1", "open", directions],
      ["psr_1", "resolved", directions],
    ],
    [true, true],
  ],
  [
    "held by one of two",
    [
      ["psr_1", "open", directions],
      ["psr_2", "open", [selling]],
      ["psr_1", "cancelled", directions],
    ],
    [true, false],
  ],
];
const unrecognized = "responsibility-unrecognized";
const counted: readonly (readonly [name: string, told: Row, disposition: string, reason: string])[] = [
  ["one that counts", {}, "included", "normal-completion"],
  [
    "one support looked at",
    {
      supportFacts: [fact("psr_2", 3, "open"), fact("psr_1", 9, "resolved"), fact("psr_2", 4, "resolved")],
      buyerToSeller: contextOnly("support-request-open"),
      operationalSignal: "responsibility-missing",
    },
    "context-only",
    "support-request-open",
  ],
  ["one for a reason we do not know", { buyerToSeller: contextOnly("weather") }, "context-only", unrecognized],
  [
    "one that counts by half",
    { buyerToSeller: { ...included, scoringDisposition: "half" }, operationalSignal: unrecognized },
    "context-only",
    unrecognized,
  ],
  ["one with an odd signal", { operationalSignal: "loud" }, "included", "normal-completion"],
];

/** Support holds the reviews of an order, and says what each counts for. */
export async function supported(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, told, may] of held) {
    const order = await ordered(bench);
    await tell(bench, `marketplace.review-hold-${order}`, holds(order, told));
    for (const [n, caller] of (["stranger", "owner"] as const).entries()) {
      const what = `a review by ${caller} of an order ${name}`;
      const ask = submit(bench, n === 0 ? praise(order) : thanks(order), caller);
      if (may[n]) await storing(bench, what, 2, () => compare.same(what, 201, ask));
      else await refused(bench, what, "review_held", ask);
    }
  }
  // Support looks at it once it is written.
  const order = await ordered(bench);
  const hold = `marketplace.review-hold-${order}`;
  const one = idsOf(await compare.same("one that is held later", 201, submit(bench, praise(order))));
  await bench.sync();
  await tell(bench, hold, holds(order, [["psr_1", "open", [buying]]]));
  for (const when of ["before its page says so", "after"]) {
    for (const step of ["update", "withdraw"] as const) {
      const ask = change(bench, one, step, "stranger", { rating: 1 });
      await refused(bench, `${step} of one on hold, ${when}`, "review_held", ask);
    }
    await bench.sync();
  }
  // Neither is shown while one is held.
  await storing(bench, "the other side of one on hold", 2, () =>
    compare.same("the other side of one on hold", 201, submit(bench, thanks(order), "owner")),
  );
  const shown = both(await reviewOf(bench, [revealed], { orderId: order }));
  const reply = change(bench, shown, "reply", "owner", answer("\u0007"));
  await refused(bench, "a reply to one on hold", "review_held", reply);
  await tell(bench, hold, holds(order, [["psr_1", "resolved", [buying]]]), 1);
  await bench.sync();

  for (const [name, told, disposition, reason] of counted) {
    const order = await ordered(bench);
    const before = scored(order, { buyerToSeller: contextOnly("external-responsibility") });
    await tell(bench, `marketplace.review-scoring-${order}`, [before, scored(order, told)]);
    const ids = idsOf(await compare.same(`${name}, by the buyer`, 201, submit(bench, praise(order))));
    await compare.same(`${name}, by the seller`, 201, submit(bench, thanks(order), "owner"));
    await bench.sync();
    const page = await compare.same(`${name}, read`, 200, (side) => at(`/reviews/${ids[side]}`, "stranger"));
    says(bench, name, page, { scoring_disposition: disposition });
    const { rows } = await bench.databases
      .on("native", context)
      .query<{
        reason: string;
      }>("SELECT payload->>'scoringReasonCode' AS reason FROM event_store_events WHERE stream_id = $1 AND stream_version = 1", [`marketplace.review-${ids.native}`]);
    compare.note(`why ${name}`, rows[0]?.reason === reason ? null : `is ${rows[0]?.reason}`);
  }
}

const unsafe = "See http://example.test";
const link = "text_unsafe_link";
const notEdited = "Reviews cannot be edited after they are revealed.";
const notTaken = "Reviews cannot be withdrawn after they are revealed.";
const early = "Reviews cannot be replied to before they are revealed.";
const isAnswered = "A reply already exists for this review.";
const redacted: Told = ["feedback-redacted", { redactedAt: then, ...byOperator }];
const answered: Told = [
  "reply-submitted",
  { replyId: id("rvr", 1), subjectAccountId: owner, feedback: "Thanks.", submittedAt: then },
];
const unanswered: Told = ["reply-withdrawn", { withdrawnAt: then, ...byOperator }];

/** Why it cannot be updated with words that are not safe, taken back and answered. Null where it can. */
type Outcomes = readonly [update: string | null, withdraw: string | null, reply: string | null];
const left: readonly (readonly [name: string, told: readonly Told[], origin: Row, outcomes: Outcomes])[] = [
  ["a review", [], {}, [link, null, early]],
  ["one with a signal", [], { scoringOperationalSignal: "responsibility-missing" }, [link, null, early]],
  ["one with those words", [], { feedback: unsafe }, [null, null, early]],
  [
    "one updated to those words",
    [["updated", { rating: 1, feedback: ` ${unsafe} `, updatedAt: then }]],
    {},
    [null, null, early],
  ],
  ["one whose words were taken away", [redacted], { feedback: unsafe }, [link, null, early]],
  ["one that is shown", [revealed], {}, [notEdited, notTaken, null]],
  ["one that is shown twice", [revealed, revealed], {}, [notEdited, notTaken, null]],
  ["one that is shown without words", [revealed, redacted], {}, [notEdited, notTaken, null]],
  ["one that is answered", [revealed, answered], {}, [notEdited, notTaken, isAnswered]],
  ["one whose answer was taken away", [revealed, answered, unanswered], {}, [notEdited, notTaken, isAnswered]],
];

/** What each history lets be done, by the page of it and by its events alone. */
export async function histories(bench: Bench) {
  const { compare } = bench;
  for (const [name, told, origin, outcomes] of left)
    for (const [n, step] of (["update", "withdraw", "reply"] as const).entries()) {
      const one = both(await reviewOf(bench, told, origin));
      await bench.sync();
      const [what, reason] = [`${step} of ${name}`, outcomes[n]];
      const ask = change(
        bench,
        one,
        step,
        step === "reply" ? "owner" : "stranger",
        step === "reply" ? answer() : { rating: 2, feedback: unsafe },
      );
      if (reason) await refused(bench, what, reason, ask);
      else if (step === "reply") await storing(bench, what, 2, () => compare.same(what, 201, ask));
      else await storing(bench, what, 1, () => compare.same(what, 200, ask));
    }

  // An operator took it away: there is nothing more to take back.
  const gone = both(await reviewOf(bench, [revealed, taken]));
  await bench.sync();
  const back = change(bench, gone, "withdraw", "stranger");
  await storing(bench, "one an operator took away", 0, () => compare.same("one an operator took away", 200, back));
  await refused(
    bench,
    "a reply to one an operator took away",
    "Withdrawn reviews cannot be replied to.",
    change(bench, gone, "reply", "owner", answer()),
  );

  // The page has not seen what the events say.
  for (const [name, told, step, reason] of [
    ["one that is shown already", revealed, "update", notEdited],
    ["one that is shown already", revealed, "withdraw", notTaken],
    ["one an operator just took away", taken, "update", "Withdrawn reviews cannot be updated."],
  ] as const) {
    const one = await reviewOf(bench, []);
    await bench.sync();
    await tellReview(bench, one, [told], 1);
    await refused(bench, `${step} of ${name}`, reason, change(bench, both(one), step, "stranger", { rating: 1 }));
  }
  // Pages without any event.
  const without = "Review must be submitted first.";
  for (const [step, n, reason] of [
    ["update", reviews.unseen, without],
    ["withdraw", reviews.unseen, without],
    ["withdraw", reviews.withdrawn, without],
    ["update", reviews.withdrawn, "Only active reviews can be updated."],
    ["update", reviews.replied, notEdited],
    ["withdraw", reviews.replied, notTaken],
    ["update", reviews.heldUnseen, "review_held"],
    ["withdraw", reviews.held, "review_held"],
  ] as const) {
    const ask = change(bench, both(review(n)), step, "stranger", { rating: 1 });
    await refused(bench, `${step} of the page ${n}`, reason, ask);
  }
  await align(bench);
  await bench.sync();
}

/** Changes what is stored of the last event of a kind on each side while `during` runs. */
export async function broken({ databases }: Bench, kind: string, set: string, during: () => Promise<void>) {
  const back: (() => Promise<unknown>)[] = [];
  for (const side of sides) {
    const db = databases.on(side, context);
    type Stored = Readonly<{ event_id: string; payload: string; account: string }>;
    const { rows } = await db.query<Stored>(
      `SELECT event_id, payload::text AS payload, for_account_id AS account FROM event_store_events
        WHERE event_type = $1 ORDER BY global_position DESC LIMIT 1`,
      [kind],
    );
    const { event_id, payload, account } = rows[0]!;
    await db.query(`UPDATE event_store_events SET ${set} WHERE event_id = $1`, [event_id]);
    const right = "payload = $2::jsonb, event_type = $3, for_account_id = $4";
    back.push(() =>
      db.query(`UPDATE event_store_events SET ${right} WHERE event_id = $1`, [event_id, payload, kind, account]),
    );
  }
  await during();
  for (const restore of back) await restore();
}
/** Puts a value into what an event says. */
export const put = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;

/** What an attempt and its review say, changed so that no command wrote it. */
export async function damaged(bench: Bench) {
  const { compare } = bench;
  const ask = submit(bench, praise(await ordered(bench)));
  await compare.same("one before the damage", 201, ask);
  const again = async (name: string, reason: string | null) => {
    for (const door of ["front", "back"] as const)
      if (reason === null) await compare.same(`${name}, ${door}`, 201, ask, { door });
      else await refused(bench, `${name}, ${door}`, reason, ask, { door });
  };
  const incomplete = "Marketplace recovery history is incomplete.";
  const unconfirmed = "Marketplace business outcome could not be confirmed.";
  for (const [name, set, reason] of [
    ["an attempt that says more", "payload = payload || '{\"more\": 1}'", incomplete],
    ["an attempt of another version", put("result,version", "2"), incomplete],
    ["an attempt that came to nothing", "payload = payload - 'result'", incomplete],
    ["an attempt that is not done", put("recovery,ownerStatus", '"prepared"'), incomplete],
    ["an attempt for another", put("recovery,canonicalRequestHash", `"${"0".repeat(64)}"`), "attempt_conflict"],
    ["an attempt without a hash", put("recovery,canonicalRequestHash", '"0"'), incomplete],
    ["an attempt of another kind", "event_type = 'marketplace.mutation-attempt.begun'", incomplete],
    ["an attempt of another account", `for_account_id = '${owner}'`, incomplete],
  ] as const)
    await broken(bench, "marketplace.mutation-attempt.completed", set, () => again(name, reason));
  for (const [name, set] of [
    ["a review that says something else", put("feedback", '"Other."')],
    ["a review of another order", put("orderId", '"ord_1"')],
    ["a review of another account", `for_account_id = '${owner}'`],
    ["a review of another kind", "event_type = 'marketplace.review.begun'"],
  ] as const)
    await broken(bench, "marketplace.review.submitted", set, () => again(name, unconfirmed));
  await again("one with nothing wrong", null);

  // An event no command writes is a failure here, and there a reason the caller is told.
  const one = await reviewOf(bench, [revealed]);
  const move = (from: number, to: number) =>
    everywhere(
      bench,
      "UPDATE event_store_events SET stream_version = $3 WHERE stream_id = $1 AND stream_version = $2",
      [`marketplace.review-${one}`, from, to],
    );
  const caller: CallerName = "owner";
  const reply = change(bench, both(one), "reply", caller, answer());
  await move(2, 3);
  await compare.alone("a reply to a review with a gap", "native", reply("native"), "front", 500);
  await move(3, 2);
  await compare.same("a reply to the review without the gap", 201, reply);
  await align(bench);
}

/** Texts no log may hold. */
const unspoken = ["Packed with care", "Thank you", "example.test/a", "Not about the order"];

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["marketplace_review_pages", "submitted_at, order_id, author_account_id, rating_contribution_version"],
    ["marketplace_review_summary_pages", "account_id"],
    ["marketplace_review_hold_pages", "order_id"],
    ["marketplace_review_eligibility_pages", "order_id, author_account_id"],
    ["platform_policy_documents", "created_at, document_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, context, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/reviews/{id}/reply"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unspoken])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
