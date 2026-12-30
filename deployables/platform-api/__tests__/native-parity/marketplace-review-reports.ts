import type { Bench } from "./bench";
import { accounts } from "./callers";
import { put, broken } from "./marketplace-review-states";
import {
  align,
  attempt,
  both,
  change,
  context,
  doors,
  refused,
  revealed,
  reviewOf,
  says,
  storing,
  taken,
  tell,
  whyNot,
} from "./marketplace-review-told";
import { review, reviews } from "./marketplace-reviews";
import type { Row } from "./marketplace-words";

const { owner } = accounts;
const twice = "report_already_submitted";

/** What an account says of a review it reports. */
export const complaint = (more: Row = {}) => ({
  attemptId: attempt(),
  reason: "spam-or-manipulation",
  details: "It sells another shop.",
  sourceRoutePath: "/account/reviews",
  ...more,
});
const report = (bench: Bench, one: string, body: unknown, caller: Parameters<typeof change>[3] = "owner") =>
  change(bench, both(one), "report", caller, body);

/** A review anyone may see. */
export async function shown(bench: Bench) {
  const one = await reviewOf(bench, [revealed]);
  await bench.sync();
  return one;
}

/** Each account reports a review once, whichever host it asks. */
export async function reported(bench: Bench) {
  const { compare } = bench;
  for (const [n, reason] of [
    "harassment-or-abuse",
    "hate-or-discrimination",
    "personal-information",
    "spam-or-manipulation",
    "other",
  ].entries()) {
    const [here, there] = doors[n % 2]!;
    const one = await shown(bench);
    const body = complaint({ reason: ` ${reason}\n`, details: n === 0 ? undefined : ` Reason ${n}.\t` });
    const name = `a report for ${reason}, ${here}`;
    const first = await storing(bench, name, 2, () =>
      compare.same(name, 201, report(bench, one, body), { door: here }),
    );
    says(bench, name, first, { status: "submitted", targetType: "review", targetId: one, version: 1 });
    await storing(bench, `${name}, again`, 0, async () => {
      for (const door of [there, here]) {
        // Where it was sent from is not a part of what is asked for.
        const same = report(bench, one, { ...body, reason, sourceRoutePath: undefined });
        const again = await compare.same(`${name}, again, ${door}`, 201, same, { door });
        compare.note(`${name}, again, ${door}`, again.native.text === first.native.text ? null : "is another one");
        for (const more of [{ details: "Other." }, { reason: n === 4 ? "spam-or-manipulation" : "other" }]) {
          const other = report(bench, one, { ...body, ...more });
          await refused(
            bench,
            `the name of ${name}, with ${JSON.stringify(more)}, ${door}`,
            "attempt_conflict",
            other,
            {
              door,
              status: 409,
            },
          );
        }
        const second = report(bench, one, { ...body, attemptId: attempt() });
        await refused(bench, `a second report for ${reason}, ${door}`, twice, second, { door, status: 409 });
      }
    });
    // Those who have nothing to do with the order may report it too.
    for (const caller of ["recovery", "platform admin", "checkout guest"] as const)
      await storing(bench, `${name}, by the ${caller}`, 2, () =>
        compare.same(`${name}, by the ${caller}`, 201, report(bench, one, body, caller), { door: there }),
      );
  }

  const one = await shown(bench);
  await storing(bench, "reports that are refused", 0, async () => {
    const invalid = "Review report reason is invalid.";
    for (const body of [undefined, "", "{", "[]", '"other"', "7", "null"])
      await refused(bench, `a report that is ${JSON.stringify(body)}`, whyNot(body, invalid), report(bench, one, body));
    for (const reason of [undefined, null, "", "Other", "counterfeit-concern", ["other", "other"], { other: 1 }, 7])
      await refused(
        bench,
        `a report for ${JSON.stringify(reason)}`,
        invalid,
        report(bench, one, complaint({ reason, attemptId: "" })),
      );
    const long = "Report details must be 1000 characters or fewer.";
    const noReview = "That review ID isn't valid. Open the review and try again.";
    for (const id of ["rev%201", "a%2Fb", "o".repeat(1_025)]) {
      await refused(bench, `a report of ${id.slice(0, 9)}`, noReview, report(bench, id, complaint()));
      const nameless = report(bench, id, complaint({ attemptId: "" }));
      await refused(bench, `a report of ${id.slice(0, 9)} without a name`, "invalid_attempt", nameless);
    }
    for (const [name, reason, more] of [
      ["without a name", "invalid_attempt", { attemptId: undefined }],
      ["with a short name", "invalid_attempt", { attemptId: "short", details: "a".repeat(1_001) }],
      ["that is too long", long, { details: "a".repeat(1_001) }],
      // A dragon is two of the units that are counted.
      ["of too many dragons", long, { details: ` ${"\u{1f409}".repeat(501)}` }],
      ["from nowhere", "Source route path is required.", { sourceRoutePath: " \t" }],
      ["that is too long, from nowhere", long, { details: "a".repeat(1_001), sourceRoutePath: "" }],
    ] as const)
      await refused(bench, `a report ${name}`, reason, report(bench, one, complaint(more)));
    const tooLong = complaint({ details: "a".repeat(1_001) });
    for (const [name, target, caller, reason] of [
      ["one nobody wrote", review(reviews.unknown), "owner", "Review not found."],
      ["one called something else", "rev_1%7C2", "owner", "Review not found."],
      ["one's own", one, "stranger", "Accounts cannot report a review they wrote."],
      ["one that is taken back", review(reviews.withdrawn), "owner", "This review is no longer active."],
      ["one that is not shown", review(reviews.unseen), "owner", "This review has not been revealed yet."],
      ["one on hold that is not shown", review(reviews.heldUnseen), "owner", "This review has not been revealed yet."],
      ["one on hold", review(reviews.held), "owner", "This review is not publicly available."],
    ] as const)
      await refused(bench, `a report of ${name}`, reason, report(bench, target, tooLong, caller));
  });
  // As it was stored before a report had a name.
  await tell(bench, `marketplace.report-review-${one}-account:${owner}`, [
    ["marketplace.report.submitted", { reportId: "rpt_1", targetId: one }],
  ]);
  await refused(
    bench,
    "one more after an old report",
    twice,
    report(bench, one, complaint({ details: "a".repeat(1_001) })),
    {
      status: 409,
    },
  );
  // Another account's report is another one.
  await compare.same("another's after an old report", 201, report(bench, one, complaint(), "recovery"));
  // It is told as it was, whatever became of the review.
  const gone = await shown(bench);
  const body = complaint({ reason: ["other"], details: 7 });
  await compare.same("one before it is taken away", 201, report(bench, gone, body));
  await tell(
    bench,
    `marketplace.review-${gone}`,
    [[`marketplace.review.${taken[0]}`, { reviewId: gone, ...taken[1] }]],
    2,
  );
  await bench.sync();
  await compare.same("one after it is taken away", 201, report(bench, gone, body));
  await refused(
    bench,
    "the first of another after it is taken away",
    "This review is no longer active.",
    report(bench, gone, complaint(), "recovery"),
  );
  await align(bench);
}

/** What a report says, changed so that no command wrote it. */
export async function damaged(bench: Bench) {
  const { compare } = bench;
  const one = await shown(bench);
  const body = complaint();
  await compare.same("a report before the damage", 201, report(bench, one, body));
  const later = complaint();
  for (const [name, set, second] of [
    ["says more", "payload = payload || '{\"more\": 1}'", "history_incomplete"],
    ["has another reason", put("reason", '"other"'), "history_incomplete"],
    ["has a reason of no review", put("reason", '"counterfeit-concern"'), "history_incomplete"],
    ["is of another review", put("targetId", '"rev_1"'), "history_incomplete"],
    ["is of another account", put("reporterAccountId", '"acc_1"'), "history_incomplete"],
    ["was stored by another", "for_account_id = 'acc_1'", "history_incomplete"],
    ["has no time", put("submittedAt", '"yesterday"'), "history_incomplete"],
    ["has a number for a time", put("submittedAt", "7"), "history_incomplete"],
    ["has no source", put("sourceRoutePath", '""'), "history_incomplete"],
    ["does not say what it is of", "payload = payload - 'recovery'", "history_incomplete"],
    ["has no hash", put("recovery,attemptKeyFingerprint", '"0"'), "history_incomplete"],
    ["is of another attempt", put("recovery,attemptKeyFingerprint", `"${"0".repeat(64)}"`), twice],
  ] as const)
    await broken(bench, "marketplace.report.submitted", set, async () => {
      for (const door of ["front", "back"] as const) {
        const again = report(bench, one, body);
        await refused(bench, `a report that ${name}, ${door}`, "history_incomplete", again, { door, status: 503 });
        const status = second === twice ? 409 : 503;
        await refused(bench, `a second to one that ${name}, ${door}`, second, report(bench, one, later), {
          door,
          status,
        });
      }
    });
  await compare.same("a report with nothing wrong", 201, report(bench, one, body));
  const { rows } = await bench.databases
    .on("native", context)
    .query("SELECT FROM event_store_events WHERE payload->>'attemptId' IS NOT NULL");
  compare.note("the name an account gave its change", rows.length === 0 ? null : "is stored");
  await align(bench);
}
