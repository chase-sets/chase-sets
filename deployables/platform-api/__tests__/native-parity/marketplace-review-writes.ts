import { createHash } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import type { Answers, Door } from "./compare";
import type { Side } from "./databases";
import { after } from "./freshness";
import { oneReview } from "./marketplace-review-reads";
import { broken, put } from "./marketplace-review-states";
import {
  align,
  answer,
  both,
  change,
  context,
  doors,
  events,
  idsOf,
  last,
  ordered,
  praise,
  refused,
  says,
  storing,
  submit,
  thanks,
  unread,
  whyNot,
  type Ids,
} from "./marketplace-review-told";
import { review, reviewed, reviewedOrder, reviews } from "./marketplace-reviews";
import type { Row } from "./marketplace-words";

const { owner, stranger, recovery } = accounts;

export async function callers(bench: Bench) {
  const none = oneReview(reviews.unknown);
  await everyCaller(bench, "reputation.manage", [
    ["POST", "/reviews", 400],
    ["POST", `${none}/update`, 400],
    ["POST", `${none}/withdraw`, 400],
    ["POST", `${none}/reply`, 400],
  ]);
  await everyCaller(bench, "a caller", [["POST", `${none}/report`, 400]]);
}

const tooLate = "This transaction's review window has closed.";
const notEligible = "This transaction is not eligible for review yet.";
const exists = "An active review already exists for this order and direction.";
const outOfRange = "Rating must be between 1 and 5.";
const notWhole = "Rating must be a whole number.";
const tooLong = "Feedback must be 1000 characters or fewer.";

/** What a review of an order is refused for, by what is changed in a good one. */
const wrong: readonly (readonly [name: string, reason: string, change: Row])[] = [
  ["of no order", "Order is required.", { orderId: " \ufeff" }],
  ["of null", "Order is required.", { orderId: null }],
  ["of an empty list", "Order is required.", { orderId: [] }],
  ["of nobody", "Review subject is required.", { subjectAccountId: "\t" }],
  ["of nobody and no order", "Order is required.", { subjectAccountId: null, orderId: undefined }],
  ["of oneself", "Accounts cannot review themselves.", { subjectAccountId: ` ${stranger}`, attemptId: "" }],
  ["without a name", "invalid_attempt", { attemptId: undefined }],
  ["with a number for a name", "invalid_attempt", { attemptId: 7 }],
  ["with a short name", "invalid_attempt", { attemptId: "a".repeat(21) }],
  ["with a long name", "invalid_attempt", { attemptId: "a".repeat(129) }],
  ["with an odd name", "invalid_attempt", { attemptId: `${"a".repeat(30)} ` }],
  // The first of what is wrong is told.
  ["without a name, rated too high", "invalid_attempt", { attemptId: "", rating: 9, feedback: "\0" }],
  ["of an order nobody knows", notEligible, { orderId: reviewedOrder(reviewed.unknown), rating: 9 }],
  ["of somebody else", notEligible, { subjectAccountId: recovery, feedback: "\u202e" }],
  ["that is on hold", "review_held", { orderId: reviewedOrder(reviewed.held), rating: 0 }],
  ["that is too late", tooLate, { orderId: reviewedOrder(reviewed.expired) }],
  ["that is written already", exists, { orderId: reviewedOrder(reviewed.both), rating: 0 }],
  ...[0, -1, 6, 1e21, null, false, "", " ", [], "6"].map(
    (rating) => [`rated ${JSON.stringify(rating)}`, outOfRange, { rating }] as const,
  ),
  ...[1.5, "4.5", "x", {}, [1, 2], "Infinity", "5 stars"].map(
    (rating) => [`rated ${JSON.stringify(rating)}`, notWhole, { rating }] as const,
  ),
  ["that is too long", tooLong, { feedback: "a".repeat(1_001) }],
  ["of too many dragons", tooLong, { feedback: "\u{1f409}".repeat(501) }],
  ["rated too high in too many words", outOfRange, { rating: 6, feedback: "a".repeat(1_001) }],
  ["with a bell", "text_control_character", { feedback: "a\u0007b" }],
  ["with a zero", "text_control_character", { feedback: "a\u0000b" }],
  ["with a next line", "text_control_character", { feedback: "a\u0085b" }],
  ["that turns around", "text_direction_override", { feedback: "a \u2067b" }],
  ["with a bell that turns around", "text_control_character", { feedback: "\u202e\u0007" }],
  ["with an http link", "text_unsafe_link", { feedback: "See http://example.test" }],
  ["with a script", "text_unsafe_link", { feedback: "See JavaScript:alert(1)" }],
  ["with a hidden link", "text_unsafe_link", { feedback: "See ht\u200btp://example.test" }],
  ["with a wide link", "text_unsafe_link", { feedback: "See \uff48ttp\uff1a//example.test" }],
  ["with a link in a link", "text_unsafe_link", { feedback: "https://a.example.test/http://b.example.test" }],
  [
    "with a link twice",
    "text_duplicate_link",
    { feedback: "https://Example.test/a?b=1 and (https://example.test:443/a/?b=1)." },
  ],
];

/** Nothing is stored for what cannot be done, and the first reason is the same. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const order = await ordered(bench);
  // Its time is over, and nothing has marked it.
  const over = await ordered(bench, { effective_deadline_at: "2026-12-01T00:00:00Z" });
  const before = await events(bench);
  for (const body of ["{}", "[]", '"text"', "7", "true", "null", "{", ""])
    await refused(bench, `the review ${body}`, whyNot(body, "Order is required."), submit(bench, body));
  for (const [name, reason, more] of [...wrong, ["whose time is over", tooLate, { orderId: over }]] as typeof wrong)
    await refused(bench, `a review ${name}`, reason, submit(bench, praise(order, more)));

  for (const step of ["update", "withdraw"] as const)
    for (const [name, n, caller] of [
      ["a review nobody wrote", reviews.unknown, "stranger"],
      ["another's review", reviews.replied, "owner"],
      ["a review of others", reviews.ofOthers, "owner"],
    ] as const)
      await refused(
        bench,
        `${step} of ${name}`,
        "Review not found.",
        change(bench, both(review(n)), step, caller, { rating: 9 }),
      );
  for (const named of [review(reviews.unknown), "rev_1%7C2", "ord_1"])
    await refused(
      bench,
      `a reply to ${named}`,
      "Review must be submitted first.",
      change(bench, both(named), "reply", "owner", answer()),
    );
  const replied = both(review(reviews.replied));
  for (const body of [undefined, "", "{", "[]", '"text"', "7", {}])
    await refused(
      bench,
      `a reply that is ${JSON.stringify(body)}`,
      whyNot(body, "invalid_attempt"),
      change(bench, replied, "reply", "owner", body),
    );

  for (const body of ["null", "{", "[]", "7", "{}"])
    await refused(
      bench,
      `the update ${body}`,
      whyNot(body, outOfRange),
      change(bench, both(review(reviews.unseen)), "update", "stranger", body),
    );
  const [noOrder, noAccount, noReview] = (["order", "account", "review"] as const).map(
    (what) => `That ${what} ID isn't valid. Open the ${what === "review" ? "review" : "order"} and try again.`,
  ) as [string, string, string];
  for (const id of ["ord 1", "o".repeat(1_025), "a/b", "\u00e9", "a\0"]) {
    const name = JSON.stringify(id.slice(0, 9));
    await refused(bench, `a review of the order ${name}`, noOrder, submit(bench, praise(id, { attemptId: "" })));
    const whom = praise(order, { subjectAccountId: id, attemptId: "" });
    await refused(bench, `a review of the account ${name}`, noAccount, submit(bench, whom));
  }
  const neither = praise("ord 1", { subjectAccountId: "" });
  await refused(bench, "a review of no such order and of nobody", noOrder, submit(bench, neither));
  for (const id of ["rev%201", "o".repeat(1_025), "a%2Fb"])
    for (const [step, caller] of [
      ["update", "stranger"],
      ["withdraw", "stranger"],
      ["reply", "owner"],
    ] as const)
      await refused(bench, `${step} of ${id.slice(0, 9)}`, noReview, change(bench, both(id), step, caller, {}));
  // Half a letter is none PostgreSQL keeps, and no text the native host reads.
  const half = JSON.stringify(praise(order)).replace("Packed", "\\ud800");
  await unread(bench, "a review with half a letter", submit(bench, half), 500);
  compare.note("what is refused", (await events(bench)) === before ? null : "is stored");
  await align(bench);
}

/** Hosts that do not know of each other give a review the same id. */
const isOne = ({ typescript, native }: Ids) => typescript === native && native.startsWith("rev_");

/** A review, the one of the other side, and what each may do with them. The first is written at `here`. */
async function reviewsOfAnOrder(bench: Bench, [here, there]: readonly [Door, Door]) {
  const { compare, at } = bench;
  const order = await ordered(bench);
  const said = " Fast, and \u00e9\u{1f409} \u201cpacked\u201d.\r\n\u00a0";
  const body = praise(order, { rating: "4", feedback: said });
  const name = `a review, ${here}`;
  const first = await storing(bench, name, 2, () => compare.same(name, 201, submit(bench, body), { door: here }));
  says(bench, name, first, { version: 1, status: "submitted" });
  const ids = idsOf(first);
  compare.note(`the id of ${name}`, isOne(ids) ? null : `is ${ids.typescript} and ${ids.native}`);
  const isFirst = (name: string, { typescript, native }: Answers) => {
    const same = typescript.text === first.typescript.text && native.text === first.native.text;
    compare.note(name, same ? null : "is another one");
  };
  await storing(bench, "the same review again", 0, async () => {
    for (const door of [there, here]) {
      const again = submit(bench, { ...body, rating: 4, feedback: `\t${said.trim()}` });
      isFirst(`${name}, again, ${door}`, await compare.same(`${name}, again, ${door}`, 201, again, { door }));
      for (const [what, more] of [
        ["another rating", { rating: 5 }],
        ["a rating that is none", { rating: 9 }],
        ["other words", { feedback: "Packed." }],
        ["no words", { feedback: null }],
        ["somebody else in it", { subjectAccountId: recovery }],
      ] as const) {
        const other = submit(bench, { ...body, ...more });
        await refused(bench, `the name of ${name}, with ${what}, ${door}`, "attempt_conflict", other, { door });
      }
      // No page tells of the first one yet.
      await refused(bench, `one more than ${name}, ${door}`, exists, submit(bench, praise(order)), { door });
    }
  });

  // Its author sees all of it, and the one it is about that there is one.
  const position = await last(bench);
  const read = (caller: CallerName) => (side: Side) =>
    after(bench, `/reviews/${ids[side]}`, { [context]: position }, caller);
  await compare.same(`${name}, before it is seen`, 503, read("stranger"));
  await bench.sync();
  for (const [reader, right] of [
    ["stranger", { rating: 4, feedback: said.trim(), revealed_at: null }],
    ["owner", { rating: null, feedback: null, revealed_at: null }],
  ] as const)
    says(bench, `${name}, to ${reader}`, await compare.same(`${name}, to ${reader}`, 200, read(reader)), right);

  const words = " Better: https://example.test/a, https://example.test/b ";
  for (const [n, door] of [here, there].entries()) {
    const what = `an update of ${name}, ${door}`;
    const update = change(bench, ids, "update", "stranger", { rating: [n + 2], feedback: words });
    const updated = await storing(bench, what, 1, () => compare.same(what, 200, update, { door }));
    says(bench, what, updated, { version: n + 2, status: "updated" });
    const early = "Reviews cannot be replied to before they are revealed.";
    for (const [name, reason, ask] of [
      ["an update by the other", "Review not found.", change(bench, ids, "update", "owner", { rating: 1 })],
      ["a reply before it is seen", early, change(bench, ids, "reply", "owner", answer())],
    ] as const)
      await refused(bench, `${name}, ${door}`, reason, ask, { door });
    for (const [rating, feedback, reason] of [
      [0, "\u0007", outOfRange],
      [5, "\u0007", "text_control_character"],
      [5, "https://a.test https://a.test", "text_duplicate_link"],
      [5, "a".repeat(1_001), tooLong],
    ] as const) {
      const ask = change(bench, ids, "update", "stranger", { rating, feedback });
      await refused(bench, `an update rated ${rating}: ${reason}, ${door}`, reason, ask, { door });
    }
  }

  // The name is the other's own, so it can be the same. With both written, both are shown.
  await bench.sync();
  const back = submit(bench, thanks(order, { attemptId: body.attemptId, feedback: 7, rating: true }), "owner");
  const second = await storing(bench, "the other side's review", 4, () =>
    compare.same(`the other side's review, ${there}`, 201, back, { door: there }),
  );
  await storing(bench, "both again", 0, async () => {
    for (const door of [here, there]) {
      await compare.same(`the other side's review again, ${door}`, 201, back, { door });
      // Its own events have gone on, and it still came to what it did.
      const again = await compare.same(`${name}, after its updates, ${door}`, 201, submit(bench, body), { door });
      isFirst(`${name}, after its updates, ${door}`, again);
    }
  });
  await bench.sync();
  const theirs = idsOf(second);
  for (const [reader, one, right] of [
    ["owner", ids, { rating: 3, feedback: words.trim() }],
    ["stranger", theirs, { rating: 1, feedback: null }],
  ] as const) {
    const what = `the review shown to ${reader}`;
    says(bench, what, await compare.same(what, 200, (side) => at(`/reviews/${one[side]}`, reader)), right);
  }

  await storing(bench, "changes after both were shown", 0, async () => {
    for (const door of [here, there]) {
      const edited = "Reviews cannot be edited after they are revealed.";
      const taken = "Reviews cannot be withdrawn after they are revealed.";
      for (const [name, reason, ask] of [
        ["a second review", exists, submit(bench, praise(order))],
        ["an update after it is shown", edited, change(bench, ids, "update", "stranger", { rating: 1 })],
        ["taking it back after it is shown", taken, change(bench, ids, "withdraw", "stranger")],
      ] as const)
        await refused(bench, `${name}, ${door}`, reason, ask, { door });
      for (const [caller, feedback, reason] of [
        ["stranger", "Thank you.", "Only the review subject may reply."],
        ["recovery", "\u0007", "Only the review subject may reply."],
        ["owner", " \ufeff", "Reply feedback is required."],
        ["owner", ["Thank you."], "Reply feedback is required."],
        ["owner", "a".repeat(1_001), "Reply feedback must be 1000 characters or fewer."],
        ["owner", "ftp://example.test", "text_unsafe_link"],
      ] as const) {
        const ask = change(bench, ids, "reply", caller, answer(feedback));
        await refused(bench, `a reply by ${caller}: ${reason}, ${door}`, reason, ask, { door });
      }
    }
  });
  const reply = answer(" Thank you!\n");
  const ask = change(bench, ids, "reply", "owner", reply);
  const replied = await storing(bench, `a reply, ${here}`, 2, () =>
    compare.same(`a reply, ${here}`, 201, ask, { door: here }),
  );
  says(bench, "a reply", replied, { version: 5, status: "submitted" });
  await storing(bench, "a reply again", 0, async () => {
    for (const door of [there, here]) {
      const again = await compare.same(`the same reply, ${door}`, 201, ask, { door });
      compare.note(`the same reply, ${door}`, again.native.text === replied.native.text ? null : "is another one");
      const other = change(bench, ids, "reply", "owner", { ...reply, feedback: "Thanks." });
      await refused(bench, `the name of the reply for another, ${door}`, "attempt_conflict", other, { door });
      const more = change(bench, ids, "reply", "owner", answer());
      await refused(bench, `one more reply, ${door}`, "A reply already exists for this review.", more, { door });
    }
  });
  await bench.sync();
  const shown = await compare.same("the reply to a review", 200, (side) => at(`/reviews/${ids[side]}`, "stranger"));
  says(bench, "the reply to a review", shown, { reply_feedback: "Thank you!" });
}

/** Reviews of both sides, each first written at another host. */
export async function written(bench: Bench) {
  const { compare } = bench;
  for (const pair of doors) await reviewsOfAnOrder(bench, pair);
  // What is around a name is no part of it, also where an attempt was stored by what was sent.
  const { attemptId, ...said } = praise(` ${await ordered(bench)}\n`, { subjectAccountId: `\t${owner} ` });
  const spaced = submit(bench, { attemptId, ...said });
  await compare.same("a review of an order with spaces around it", 201, spaced);
  const { feedback, orderId, rating, subjectAccountId } = said;
  const canonical = JSON.stringify({ feedback, orderId, rating, subjectAccountId });
  const asSent = put(
    "recovery,canonicalRequestHash",
    JSON.stringify(createHash("sha256").update(canonical).digest("hex")),
  );
  const again = (name: string) =>
    storing(bench, name, 0, async () => {
      for (const door of ["front", "back"] as const) {
        await compare.same(`${name}, ${door}`, 201, spaced, { door });
        const bare = { ...said, attemptId, orderId: orderId.trim(), subjectAccountId: owner };
        const other = submit(bench, { ...said, attemptId, rating: 1 });
        await refused(bench, `${name}, rated another, ${door}`, "attempt_conflict", other, { door });
        if (name.startsWith("the same"))
          await compare.same(`${name}, without, ${door}`, 201, submit(bench, bare), { door });
      }
    });
  await again("the same with spaces around it");
  await broken(bench, "marketplace.mutation-attempt.completed", asSent, () => again("one stored as it was sent"));
  for (const account of [owner, stranger]) {
    const rated = bench.at(`/accounts/${account}/review-summary`, "nobody");
    await compare.same(`what ${account} is rated after all that`, 200, rated);
  }
}

/** One that is taken back leaves room for another. */
export async function withdrawn(bench: Bench) {
  const { compare } = bench;
  for (const [here, there] of doors) {
    const order = await ordered(bench);
    const body = praise(order, { feedback: undefined });
    const ids = idsOf(await compare.same(`one to take back, ${here}`, 201, submit(bench, body), { door: here }));
    await bench.sync();
    const back = change(bench, ids, "withdraw", "stranger", "{");
    const gone = await storing(bench, `taking it back, ${there}`, 1, () =>
      compare.same(`taking it back, ${there}`, 200, back, { door: there }),
    );
    says(bench, "taking it back", gone, { version: 2, status: "withdrawn" });
    const again = (when: string, reason: string) =>
      storing(bench, `what follows ${when}`, 0, async () => {
        for (const door of [here, there]) {
          const twice = await compare.same(`taking it back again ${when}, ${door}`, 200, back, { door });
          says(bench, "taking it back again", twice, { version: 2 });
          const update = change(bench, ids, "update", "stranger", { rating: 1 });
          await refused(bench, `an update ${when}, ${door}`, reason, update, { door });
          // It was written once, whatever became of it.
          await compare.same(`the same review ${when}, ${door}`, 201, submit(bench, body), { door });
        }
      });
    await again("before that is seen", "Withdrawn reviews cannot be updated.");
    await refused(bench, "a new one before that is seen", exists, submit(bench, praise(order)));
    await bench.sync();
    await again("after that is seen", "Only active reviews can be updated.");
    const reply = change(bench, ids, "reply", "owner", answer("Why?"));
    await refused(bench, "a reply to one taken back", "Withdrawn reviews cannot be replied to.", reply);
    const next = await storing(bench, `a new one, ${here}`, 2, () =>
      compare.same(`a new one, ${here}`, 201, submit(bench, praise(order)), { door: here }),
    );
    const is = idsOf(next);
    compare.note(`the id of a new one, ${here}`, isOne(is) && is.native !== ids.native ? null : `is ${is.native}`);
    await refused(bench, `one after the new one, ${there}`, exists, submit(bench, praise(order)), { door: there });
    await bench.sync();
  }
}
