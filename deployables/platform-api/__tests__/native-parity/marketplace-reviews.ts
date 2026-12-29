import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { words, type Row } from "./marketplace-words";
import { ago, day, hour } from "./times";

/** Nobody has a name for the last of them. */
const { owner, stranger, recovery } = accounts;

/** Reviews, by what is special about each. The stranger bought from the owner, unless their name says else. */
export const reviews = {
  replied: 1,
  /** The owner's own, of the same order. */
  ofOwner: 2,
  unseen: 3,
  ofOwnerUnseen: 4,
  held: 5,
  heldUnseen: 6,
  withdrawn: 7,
  moderated: 8,
  redacted: 9,
  replyWithdrawn: 10,
  /** The owner bought from the stranger. */
  asBuyer: 11,
  unnamed: 12,
  contextOnly: 13,
  ofOthers: 14,
  odd: 15,
  unknown: 999,
} as const;
export const review = (n: number) => id("rev", n);
/** More reviews than are told at once, all of the one who is away. */
export const reviewCrowd = Array.from({ length: 53 }, (_, n) => 100 + n);

const page = (n: number, change: Row = {}): Row => ({
  review_id: review(n),
  order_id: id("ord", 700 + n),
  author_account_id: stranger,
  subject_account_id: owner,
  author_role: "buyer",
  rating: (n % 5) + 1,
  feedback: `Review ${n}`,
  status: "active",
  submitted_at: ago((n + 1) * day),
  updated_at: ago(n * hour),
  revealed_at: ago(n * day),
  reveal_reason: "counterpart-submitted",
  ...change,
});
const byOwner: Row = { author_account_id: owner, subject_account_id: stranger, author_role: "seller" };
const unseen: Row = { revealed_at: null, reveal_reason: null };
const reply = (n: number, change: Row = {}): Row => ({
  reply_id: id("rrp", n),
  reply_feedback: words,
  reply_status: "active",
  reply_submitted_at: ago(hour),
  ...change,
});
const byOperator: Row = { moderation_operator_user_id: id("usr", 9), moderation_reason: words };
const pageRows: readonly Row[] = [
  page(reviews.replied, {
    ...reply(1),
    feedback: words,
    rating_contribution_status: true,
    // More than a number holds.
    rating_contribution_version: "9007199254740993",
  }),
  page(reviews.ofOwner, { ...byOwner, order_id: id("ord", 700 + reviews.replied), reveal_reason: "window-expired" }),
  page(reviews.unseen, unseen),
  page(reviews.ofOwnerUnseen, { ...byOwner, ...unseen }),
  page(reviews.held, { held: true }),
  page(reviews.heldUnseen, { held: true, ...unseen }),
  page(reviews.withdrawn, { status: "withdrawn", withdrawn_at: ago(hour), withdrawn_by_actor_type: "author" }),
  page(reviews.moderated, {
    ...byOperator,
    status: "withdrawn",
    withdrawn_at: ago(hour),
    withdrawn_by_actor_type: "operator",
  }),
  page(reviews.redacted, { ...byOperator, feedback: null, feedback_redacted_at: ago(hour) }),
  page(reviews.replyWithdrawn, reply(2, { reply_status: "withdrawn", reply_withdrawn_at: ago(hour) })),
  page(reviews.asBuyer, { author_role: "seller" }),
  page(reviews.unnamed, { author_account_id: recovery }),
  page(reviews.contextOnly, {
    scoring_disposition: "context-only",
    scoring_reason_code: "seller-not-responsible",
    scoring_source_fact_versions: JSON.stringify([{ source: words, version: 9.5 }, null]),
    scoring_operational_signal: "late",
  }),
  page(reviews.ofOthers, { author_account_id: recovery, subject_account_id: stranger }),
  // Of another kind than any command stores.
  page(reviews.odd, { author_role: "", status: "active", rating: -7, scoring_source_fact_versions: '"text"' }),
  ...reviewCrowd.map((n) =>
    page(n, {
      subject_account_id: recovery,
      author_role: n % 2 ? "buyer" : "seller",
      // Three at a time.
      updated_at: ago((n - (n % 3)) * hour),
    }),
  ),
];

/** Orders both may review, by how far each side is. */
export const reviewed = {
  both: 1,
  unseen: 2,
  open: 3,
  held: 4,
  expired: 5,
  /** It has a review that was withdrawn, and one after the time was over. */
  again: 6,
  /** Of others than those the order is between. */
  swapped: 7,
  withoutOrder: 8,
  ofNobodyNamed: 9,
  unknown: 999,
} as const;
export const reviewedOrder = (n: number) => id("ord", 900 + n);

/** Whom the two sides of an order may review: the stranger bought it from the owner. */
export const eligible = (order: string, eligibleSince: number, change: Row = {}): readonly Row[] =>
  (
    [
      [stranger, owner, "buyer"],
      [owner, stranger, "seller"],
    ] as const
  ).map(([author, subject, role]) => ({
    order_id: order,
    author_account_id: author,
    subject_account_id: subject,
    author_role: role,
    eligible_at: ago(eligibleSince),
    effective_deadline_at: ago(eligibleSince - 60 * day),
    submission_state: "allowed",
    reminder_armed_at: ago(eligibleSince),
    updated_at: ago(hour),
    ...change,
  }));
const both = (n: number, change: Row = {}) => eligible(reviewedOrder(n), n * day, change);
const eligibleRows: readonly Row[] = [
  ...both(reviewed.both),
  ...both(reviewed.unseen),
  ...both(reviewed.open),
  ...both(reviewed.held, { submission_state: "held", hold_started_at: ago(hour), paused_remaining_ms: 5 }),
  ...both(reviewed.expired, { submission_state: "expired", effective_deadline_at: ago(hour) }),
  ...both(reviewed.again, { submission_state: "expired", effective_deadline_at: "2026-12-01T00:00:00Z" }),
  ...both(reviewed.swapped),
  ...both(reviewed.withoutOrder),
  ...both(reviewed.ofNobodyNamed)
    .slice(0, 1)
    .map((row) => ({ ...row, subject_account_id: recovery })),
];
const sale = (n: number, change: Row = {}): Row => ({
  order_id: reviewedOrder(n),
  buyer_account_id: stranger,
  seller_account_id: owner,
  status: "delivered",
  buyer_email: "buyer@example.test",
  created_at: ago(90 * day),
  updated_at: ago(day),
  ...change,
});
const sales: readonly Row[] = [
  ...[reviewed.both, reviewed.unseen, reviewed.open, reviewed.held, reviewed.expired, reviewed.again].map((n) =>
    sale(n),
  ),
  sale(reviewed.swapped, { buyer_account_id: owner, seller_account_id: stranger }),
  sale(reviewed.ofNobodyNamed, { seller_account_id: recovery }),
];
/** The reviews of those orders, which are not among the owner's above. */
const written = (n: number, order: number, change: Row = {}) => page(n, { order_id: reviewedOrder(order), ...change });
const orderRows: readonly Row[] = [
  written(41, reviewed.both),
  written(42, reviewed.both, byOwner),
  written(43, reviewed.unseen, unseen),
  written(44, reviewed.again, { status: "withdrawn", withdrawn_at: ago(day) }),
  written(45, reviewed.again, byOwner),
];

export async function seedReviews(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["marketplace_review_pages", [...pageRows, ...orderRows]],
    [
      "marketplace_review_account_sources",
      (
        [
          [owner, words],
          [stranger, "Stranger"],
        ] as const
      ).map(([account_id, display_name]) => ({ account_id, display_name, status: "active", updated_at: ago(day) })),
    ],
    [
      "marketplace_review_summary_pages",
      [
        {
          account_id: owner,
          average_rating_as_seller: "4.5",
          review_count_as_seller: 9,
          rating_count_as_seller: 8,
          rating_1_count_as_seller: 1,
          rating_2_count_as_seller: 0,
          rating_3_count_as_seller: 2,
          rating_4_count_as_seller: 3,
          rating_5_count_as_seller: 4,
          average_rating_as_buyer: "5",
          review_count_as_buyer: 7,
          rating_count_as_buyer: 6,
          rating_1_count_as_buyer: 5,
          rating_2_count_as_buyer: 11,
          rating_3_count_as_buyer: 12,
          rating_4_count_as_buyer: 13,
          rating_5_count_as_buyer: 14,
          updated_at: ago(hour),
        },
        { account_id: stranger, updated_at: "2026-12-01T00:00:00Z" },
        { account_id: recovery, average_rating_as_buyer: "0.05", updated_at: ago(day) },
      ],
    ],
    ["marketplace_review_eligibility_pages", eligibleRows],
    ["marketplace_review_order_sources", sales],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}
