import { everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { everywhere } from "./marketplace-offer-changes";
import { review, reviewed, reviewedOrder, reviews } from "./marketplace-reviews";
import type { Row } from "./marketplace-words";
import { expected, unread } from "./payments-reads";

type Items = Readonly<{ items: readonly Row[]; total: number; count: number }>;

export const writtenReviews = "/reviews/written";
export const receivedReviews = "/reviews/received";
export const oneReview = (n: number) => `/reviews/${review(n)}`;
export const opportunity = (n: number) => `/reviews/opportunities/orders/${reviewedOrder(n)}`;
export const rated = (account: string) => `/accounts/${account}/review-summary`;
export const reviewsOf = (account: string) => `/accounts/${account}/reviews`;

const { owner, stranger, recovery, platform } = accounts;

/** Each list, by who may read it and what of it the caller asks for. */
export async function reviewLists(bench: Bench) {
  const { compare, at } = bench;
  const told = async (name: string, path: string, caller: CallerName, right: readonly number[]) => {
    const { native } = await compare.same(name, 200, at(path, caller));
    const counts = () => {
      const { items, total, count } = native.json<Items>();
      return [items.length, total, count];
    };
    expected(bench, name, native, counts, right);
    return native;
  };
  for (const [path, caller, right] of [
    [writtenReviews, "owner", [4, 4, 4]],
    [writtenReviews, "owner by bearer", [4, 4, 4]],
    [writtenReviews, "viewer", [4, 4, 4]],
    [writtenReviews, "agent", [4, 4, 4]],
    [writtenReviews, "stranger", [50, 67, 50]],
    [writtenReviews, "recovery", [2, 2, 2]],
    [receivedReviews, "owner", [15, 15, 15]],
    [receivedReviews, "stranger", [5, 5, 5]],
    [receivedReviews, "recovery", [50, 53, 50]],
    [reviewsOf(owner), "nobody", [8, 8, 8]],
    [reviewsOf(owner), "owner", [8, 8, 8]],
    [reviewsOf(owner), "stranger", [8, 8, 8]],
    [reviewsOf(stranger), "nobody", [4, 4, 4]],
    [reviewsOf(recovery), "nobody", [50, 53, 50]],
    [reviewsOf(platform), "nobody", [0, 0, 0]],
    [reviewsOf("nobody"), "nobody", [0, 0, 0]],
    [reviewsOf("%F0%9F%90%89"), "nobody", [0, 0, 0]],
    [reviewsOf("%20"), "nobody", [0, 0, 0]],
  ] as const)
    await told(`${path} to ${caller}`, path, caller, right);

  // A role is what the account was in the order, not what the author was.
  for (const [path, caller, seller, buyer, whole] of [
    [writtenReviews, "owner", 4, 0, [4, 4, 4]],
    [writtenReviews, "stranger", 28, 38, [50, 67, 50]],
    [receivedReviews, "owner", 13, 1, [15, 15, 15]],
    [receivedReviews, "stranger", 1, 4, [5, 5, 5]],
    [reviewsOf(owner), "nobody", 6, 1, [8, 8, 8]],
    [reviewsOf(stranger), "nobody", 1, 3, [4, 4, 4]],
  ] as const) {
    for (const [role, total] of [
      ["seller", seller],
      ["buyer", buyer],
    ] as const)
      await told(`${path} as a ${role}, to ${caller}`, `${path}?role=${role}`, caller, [total, total, total]);
    await told(`${path} as both, to ${caller}`, `${path}?role=buyer&role=seller`, caller, [buyer, buyer, buyer]);
    for (const role of ["", "Seller", "%20seller", "operator"])
      await told(`${path} as ${role}, to ${caller}`, `${path}?role=${role}`, caller, whole);
  }
  for (const [query, right] of [
    ["limit=2", [2, 53, 2]],
    ["limit=2&offset=1", [2, 53, 2]],
    ["limit=2&offset=52", [1, 53, 1]],
    ["offset=53", [0, 53, 0]],
    ["offset=50", [3, 53, 3]],
    ["limit=0", [1, 53, 1]],
    ["limit=-3&offset=-3", [1, 53, 1]],
    ["limit=1000", [53, 53, 53]],
    ["limit=&offset=", [1, 53, 1]],
    ["limit=0x2&offset=1e0", [2, 53, 2]],
    ["%6Cimit=2&limit=1", [2, 53, 2]],
  ] as const) {
    await told(`received by ${query}`, `${receivedReviews}?${query}`, "recovery", right);
    await told(`public by ${query}`, `${reviewsOf(recovery)}?${query}`, "nobody", right);
  }
  await told("written by a role and a page", `${writtenReviews}?role=seller&limit=2&offset=27`, "stranger", [1, 28, 1]);

  // What the one a review is about may not see yet, its author does.
  const [mine, theirs, anyones] = [
    await told("the owner's own", writtenReviews, "owner", [4, 4, 4]),
    await told("those of the owner", receivedReviews, "owner", [15, 15, 15]),
    await told("those of the owner, to anyone", reviewsOf(owner), "nobody", [8, 8, 8]),
  ];
  const shown = (answer: typeof mine, n: number) => () => {
    const one = answer.json<Items>().items.find(({ review_id }) => review_id === review(n));
    return one && [one.rating, one.feedback];
  };
  for (const [name, answer, n, right] of [
    ["an unseen one, to its author", mine, reviews.ofOwnerUnseen, [5, "Review 4"]],
    ["an unseen one", theirs, reviews.unseen, [null, null]],
    ["a held one", theirs, reviews.held, [null, null]],
    ["a held one that is unseen", theirs, reviews.heldUnseen, [null, null]],
    ["a withdrawn one", theirs, reviews.withdrawn, [3, "Review 7"]],
    ["one whose words were taken away", theirs, reviews.redacted, [5, null]],
    ["an unseen one, to anyone", anyones, reviews.unseen, undefined],
    ["a held one, to anyone", anyones, reviews.held, undefined],
    ["a withdrawn one, to anyone", anyones, reviews.withdrawn, undefined],
    ["one of a buyer, to anyone", anyones, reviews.asBuyer, [2, "Review 11"]],
  ] as const)
    expected(bench, name, answer, shown(answer, n), right);

  // Only the account itself is told the order in the list anyone may read, and only where it may read reviews.
  const namesOf = (answer: typeof mine) => () => Object.keys(answer.json<Items>().items[0]!).length;
  const has = (answer: typeof mine, name: string) => () =>
    answer.json<Items>().items.filter((one) => name in one).length;
  for (const [caller, names] of [
    ["owner", 18],
    ["owner by bearer", 18],
    ["viewer", 18],
    ["agent", 18],
    ["agent of the catalog only", 17],
    ["stranger", 17],
    ["platform admin", 17],
    ["checkout guest", 17],
    ["revoked session", 17],
    ["nobody", 17],
  ] as const) {
    const name = `the names of the owner's, to ${caller}`;
    const answer = await told(name, reviewsOf(owner), caller, [8, 8, 8]);
    expected(bench, name, answer, namesOf(answer), names);
    expected(bench, name, answer, has(answer, "order_id"), names === 18 ? 8 : 0);
  }
  for (const [name, answer] of [
    ["the names of one's own", mine],
    ["the names of those of the owner", theirs],
  ] as const)
    expected(bench, name, answer, namesOf(answer), 22);
  // What a reply said is told while it stands.
  const replies = (answer: typeof mine) => () =>
    [reviews.replied, reviews.replyWithdrawn].map((n) => {
      const one = answer.json<Items>().items.find(({ review_id }) => review_id === review(n))!;
      return [one.reply_status, one.reply_feedback === null];
    });
  for (const [name, answer] of [
    ["the replies to those of the owner", theirs],
    ["the replies to those of the owner, to anyone", anyones],
  ] as const)
    expected(bench, name, answer, replies(answer), [
      ["active", false],
      ["withdrawn", true],
    ]);
}

/** One review, what an account is rated, and whom one may review. */
export async function reviewDetails(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, author, subject] of [
    ["replied", "stranger", "owner"],
    ["ofOwner", "owner", "stranger"],
    ["unseen", "stranger", "owner"],
    ["ofOwnerUnseen", "owner", "stranger"],
    ["held", "stranger", "owner"],
    ["heldUnseen", "stranger", "owner"],
    ["withdrawn", "stranger", "owner"],
    ["moderated", "stranger", "owner"],
    ["redacted", "stranger", "owner"],
    ["replyWithdrawn", "stranger", "owner"],
    ["asBuyer", "stranger", "owner"],
    ["unnamed", "recovery", "owner"],
    ["contextOnly", "stranger", "owner"],
    ["ofOthers", "recovery", "stranger"],
    ["odd", "stranger", "owner"],
  ] as const) {
    const isBlind = ["unseen", "ofOwnerUnseen", "held", "heldUnseen"].includes(name);
    for (const caller of [author, subject]) {
      const title = `the review ${name}, to ${caller}`;
      const { native } = await compare.same(title, 200, at(oneReview(reviews[name]), caller));
      const hidden = isBlind && caller === subject;
      expected(bench, title, native, () => native.json<Row>().rating === null, hidden);
    }
    const another = (["recovery", "stranger", "owner"] as const).find((one) => one !== author && one !== subject)!;
    await compare.same(`the review ${name}, to another`, 404, at(oneReview(reviews[name]), another));
  }
  for (const named of [review(reviews.unknown), "nothing", "%20", "%F0%9F%90%89", "opportunities"])
    await compare.same(`a review called ${named}`, 404, at(`/reviews/${named}`, "owner"));

  for (const [account, caller, right] of [
    [owner, "nobody", ["4.50", 9, "5.00", 14]],
    [owner, "owner", ["4.50", 9, "5.00", 14]],
    [stranger, "nobody", [null, 0, null, 0]],
    // Nobody has a name for it.
    [recovery, "nobody", [null, 0, "0.05", 0]],
    [platform, "nobody", [null, 0, null, 0]],
    ["nobody", "nobody", [null, 0, null, 0]],
    ["%20a%22%F0%9F%90%89", "nobody", [null, 0, null, 0]],
  ] as const) {
    const name = `what ${account} is rated, to ${caller}`;
    const { native } = await compare.same(name, 200, at(rated(account), caller));
    const told = () => {
      const one = native.json<Row>();
      return [
        one.average_rating_as_seller,
        one.review_count_as_seller,
        one.average_rating_as_buyer,
        one.rating_5_count_as_buyer,
      ];
    };
    expected(bench, name, native, told, right);
  }

  for (const [name, caller, right] of [
    ["both", "stranger", [review(41), "allowed", null, false]],
    ["both", "owner", [review(42), "allowed", null, false]],
    ["unseen", "stranger", [review(43), "allowed", null, false]],
    ["unseen", "owner", [null, "allowed", null, false]],
    ["open", "stranger", [null, "allowed", null, false]],
    ["open", "viewer", [null, "allowed", null, false]],
    ["held", "owner", [null, "held", "feedback-on-hold", false]],
    ["expired", "stranger", [null, "expired", null, true]],
    ["again", "stranger", [null, "expired", null, true]],
    ["again", "owner", [review(45), "expired", null, false]],
    ["ofNobodyNamed", "stranger", [null, "allowed", null, false]],
  ] as const) {
    const title = `whom ${caller} may review: ${name}`;
    const { native } = await compare.same(title, 200, at(opportunity(reviewed[name]), caller));
    const told = () => {
      const one = native.json<Row>();
      return [one.active_review_id, one.submission_state, one.hold_reason, one.window_expired];
    };
    expected(bench, title, native, told, right);
  }
  for (const [name, caller] of [
    ["both", "recovery"],
    ["swapped", "stranger"],
    ["swapped", "owner"],
    ["withoutOrder", "stranger"],
    ["ofNobodyNamed", "recovery"],
    ["ofNobodyNamed", "owner"],
    ["unknown", "owner"],
  ] as const)
    await compare.same(`nobody to review: ${name}, for ${caller}`, 404, at(opportunity(reviewed[name]), caller));
  await compare.same("an order by an odd name", 404, at("/reviews/opportunities/orders/%F0%9F%90%89", "owner"));
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "reputation.view", [
    ["GET", writtenReviews, 200],
    ["GET", `${receivedReviews}?limit=1`, 200],
    ["GET", oneReview(reviews.unknown), 404],
    ["GET", opportunity(reviewed.unknown), 404],
  ]);
  await everyCaller(bench, "nothing", [
    ["GET", rated(owner), 200],
    ["GET", `${reviewsOf(owner)}?limit=1`, 200],
  ]);
}

/** Pages nobody can count, and times no command writes. */
export async function unreadReviews(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, caller] of [
    [writtenReviews, "owner"],
    [receivedReviews, "owner"],
    [reviewsOf(owner), "nobody"],
  ] as const)
    for (const query of ["limit=ten", "limit=1.5", "offset=1.5", "offset=Infinity", "offset=1e19"]) {
      const [name, ask] = [`${path} by ${query}`, at(`${path}?${query}`, caller)];
      const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: { code: string } }>();
      compare.note(name, error.code === "invalid_query" ? null : `is refused as ${error.code}`);
    }
  const { replied } = reviews;
  const { both, open, again } = reviewed;
  // A time that is none cannot be read, unless the database writes it as text.
  for (const time of ["infinity", "-infinity", "0099-12-31T23:59:59.999999Z", "2026-12-01T00:00:00Z"]) {
    for (const [table, column, key, of] of [
      ["marketplace_review_pages", "reply_submitted_at", "review_id", review(replied)],
      ["marketplace_review_pages", "revealed_at", "review_id", review(45)],
      ["marketplace_review_summary_pages", "updated_at", "account_id", owner],
      ["marketplace_review_eligibility_pages", "eligible_at", "order_id", reviewedOrder(both)],
      ["marketplace_review_eligibility_pages", "effective_deadline_at", "order_id", reviewedOrder(open)],
    ] as const)
      await everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${key} = $2`, [time, of]);
    for (const [path, caller, isText] of [
      [oneReview(replied), "owner", false],
      [reviewsOf(owner), "nobody", false],
      [opportunity(both), "stranger", false],
      [opportunity(open), "stranger", true],
      [opportunity(again), "owner", true],
      [rated(owner), "nobody", true],
    ] as const) {
      const [name, ask] = [`${path} at ${time}`, at(path, caller)];
      if (isText || time.startsWith("2026")) await compare.same(name, 200, ask);
      else await unread(bench, name, ask, 200);
    }
  }
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [review(reviews.replied), "Review 4", "buyer@example.test"];
