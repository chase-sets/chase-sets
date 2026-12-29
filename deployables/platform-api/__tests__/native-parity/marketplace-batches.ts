import { createHash } from "node:crypto";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts } from "./callers";
import { appendListing, contextOf, created, published, type Told } from "./marketplace-histories";
import { listing, type Row } from "./marketplace-words";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const requestHash = sha("request");

/** What a browser made up for a command. */
const key = (n: number) => `parity-key-${String(n).padStart(12, "0")}`;
export type Batch = Readonly<{ id: string; family: string; isBulk: boolean }>;
const batch = (n: number, family: string, command: string, isBulk = false): Batch => ({
  id: `${key(n)}_${command}`,
  family,
  isBulk,
});
const pauses = (n: number) => batch(n, "listing.pause", "bulk-pause-listings", true);

const fingerprint = (of: Batch, target: string, account: string = accounts.owner) => {
  const kind = of.family.startsWith("seller.") ? "seller" : "listing";
  return sha(
    `[${JSON.stringify(account)},${JSON.stringify(of.family)},{"id":${JSON.stringify(target)},"kind":"${kind}"},${JSON.stringify(of.id)}]`,
  );
};
/** An event an attempt left at its target. */
const made = (of: Batch, target: string, index: number, change: Row = {}): NonNullable<Told[2]> => ({
  eventId: `mla_${fingerprint(of, target)}:${index}`,
  metadata: {
    marketplaceAttempt: {
      schemaVersion: 1,
      mutationKind: of.family,
      attemptKeyFingerprint: fingerprint(of, target),
      requestHash,
      ...change,
    },
  },
});

/** Batches, by what became of each. */
export const batches = {
  done: pauses(1),
  partly: pauses(2),
  unread: pauses(3),
  sentAgain: pauses(4),
  contradicted: pauses(5),
  ofAnother: pauses(6),
  many: batch(7, "listing.withdraw", "bulk-withdraw-listings", true),
  waiting: batch(8, "listing.pause", "pauseListing"),
  refused: batch(9, "listing.update-price", "updateListingPrice"),
  failed: batch(10, "listing.publish", "publishListing"),
  withoutChange: batch(11, "listing.publish", "publishListing"),
  elsewhere: batch(12, "listing.pause", "pauseListing"),
  halfDone: batch(13, "listing.update-quantity", "updateListingQuantityCap"),
  withAGap: batch(14, "listing.withdraw", "withdrawListing"),
  offers: batch(15, "seller.availability", "disableSellerListingAvailability"),
  capacity: batch(16, "seller.order-capacity", "setSellerOrderCapacity"),
  ofAnotherSeller: batch(17, "seller.away", "scheduleSellerAwayWindow"),
  /** Its key does not end in what was asked for. */
  misnamed: batch(18, "listing.withdraw", "pauseListing"),
  never: batch(19, "listing.pause", "pauseListing"),
} as const;

/** The targets of the batches, which have events and no page. */
const [one, two, three, gap] = [200, 201, 202, 203] as const;
/** One that is really paused in the course of the test. */
export const pausable = [204, 205] as const;
const crowded = Array.from({ length: 120 }, (_, n) => listing(300 + n));

type Entry = readonly [target: string, outcome: string, version: number, change?: Row];
const fact = (of: Batch, entries: readonly Entry[], change: Row = {}, account?: string) => ({
  schemaVersion: 1,
  family: of.family,
  batchKeyFingerprint: sha(JSON.stringify(["listing-batch", account ?? accounts.owner, of.family, of.id])),
  entries: entries.map(([targetId, outcome, version, more]) => ({
    targetId,
    attemptKeyFingerprint: fingerprint(of, targetId, account),
    requestHash,
    outcome,
    version,
    ...more,
  })),
  ...change,
});

export async function seedBatches(pool: PgTransactionalPool) {
  const { owner, stranger } = accounts;
  const paused = (of: Batch, n: number, change?: Row): Told => [
    "paused",
    { reason: "seller" },
    made(of, listing(n), 0, change),
  ];
  const targets: Readonly<Record<number, readonly Told[]>> = {
    [one]: [created(one), published(one), paused(batches.done, one), published(one), paused(batches.partly, one)],
    [two]: [
      created(two),
      published(two),
      paused(batches.done, two),
      published(two),
      // Of the same key, for something else.
      paused(batches.elsewhere, two, { requestHash: sha("another") }),
    ],
    [three]: [
      created(three),
      ["purchase-limits-updated", { purchaseLimits: null }, made(batches.halfDone, listing(three), 0)],
      published(three),
      paused(batches.sentAgain, three),
    ],
    [gap]: [created(gap), published(gap), ["withdrawn", {}, made(batches.withAGap, listing(gap), 0)]],
    [pausable[0]]: [created(pausable[0]), published(pausable[0])],
    [pausable[1]]: [created(pausable[1])],
  };
  for (const [n, events] of Object.entries(targets)) await appendListing(pool, Number(n), events, owner);

  const store = createPostgresEventStore({ pool });
  const append = (streamId: string, account: string, events: readonly Row[]) =>
    store.appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: contextOf(account),
      events,
    } as unknown as Parameters<typeof store.appendToStream>[0]);
  const { eventId, metadata } = made(batches.offers, owner, 0);
  await append(`marketplace.seller-listing-availability-${owner}`, owner, [
    { eventType: "marketplace.seller-listing-availability.offers-disabled", payload: {}, eventId, metadata },
  ]);

  type Recorded = readonly [of: Batch, facts: readonly Row[], account?: string, origin?: string];
  const recorded: readonly Recorded[] = [
    [
      batches.done,
      [
        fact(batches.done, [
          [listing(two), "succeeded", 3],
          [listing(one), "succeeded", 3],
        ]),
      ],
    ],
    [
      batches.partly,
      [
        fact(batches.partly, [
          [listing(one), "unknown", 0],
          [listing(two), "unknown", 0],
          [listing(three), "conflict", 4],
        ]),
      ],
      owner,
      "prepared",
    ],
    [batches.unread, [fact(batches.unread, [[listing(one), "succeeded", 3]], { note: "a" })]],
    [
      batches.sentAgain,
      [
        fact(batches.sentAgain, [[listing(three), "unknown", 0]]),
        fact(batches.sentAgain, [[listing(three), "succeeded", 4]]),
        fact(batches.sentAgain, [[listing(three), "succeeded", 4]]),
      ],
      owner,
      "direct",
    ],
    [
      batches.contradicted,
      [
        fact(batches.contradicted, [[listing(three), "succeeded", 4]]),
        fact(batches.contradicted, [[listing(three), "error", 4]]),
      ],
    ],
    [batches.ofAnother, [fact(batches.ofAnother, [[listing(21), "unknown", 0]], {}, stranger)], stranger],
    // No fact names more than two hundred, and no look at their events takes more than fifty.
    [
      batches.many,
      [
        fact(
          batches.many,
          crowded.map((target) => [target, "unknown", 0]),
        ),
      ],
    ],
    [batches.waiting, [fact(batches.waiting, [[listing(two), "unknown", 0]])]],
    [batches.refused, [fact(batches.refused, [[listing(two), "conflict", 5]])]],
    [batches.failed, [fact(batches.failed, [[listing(two), "error", 0]])]],
    [batches.withoutChange, [fact(batches.withoutChange, [[listing(two), "succeeded", 5, { noOp: true }]])]],
    [batches.elsewhere, [fact(batches.elsewhere, [[listing(two), "succeeded", 5]])]],
    [batches.halfDone, [fact(batches.halfDone, [[listing(three), "unknown", 0]])]],
    [batches.withAGap, [fact(batches.withAGap, [[listing(gap), "succeeded", 3]])]],
    [batches.offers, [fact(batches.offers, [[owner, "succeeded", 1]])]],
    [batches.capacity, [fact(batches.capacity, [[owner, "succeeded", 1]])]],
    [batches.ofAnotherSeller, [fact(batches.ofAnotherSeller, [[stranger, "unknown", 0]])]],
    [batches.misnamed, [fact(batches.misnamed, [[listing(two), "unknown", 0]])]],
  ];
  for (const [of, facts, account = owner, origin] of recorded) {
    const stream = sha(JSON.stringify(["listing-batch", account, of.family, of.id]));
    await append(
      `marketplace.listing-batch-v1-${stream}`,
      account,
      facts.map((payload) => ({
        eventType: "marketplace.listing-batch.recorded",
        payload,
        ...(origin && { metadata: { listingBatchOrigin: origin } }),
      })),
    );
  }
  // An event that is not there any more.
  await pool.query("DELETE FROM event_store_events WHERE stream_id = $1 AND stream_version = 2", [
    `marketplace.listing-${listing(gap)}`,
  ]);
}

/** What each comes to for the seller: its phase, and the outcome of each target. */
export const outcomes = {
  done: ["succeeded", ["succeeded", "succeeded"]],
  partly: ["partial", ["succeeded", "unknown", "conflict"]],
  unread: ["ambiguous", []],
  sentAgain: ["succeeded", ["succeeded"]],
  contradicted: ["ambiguous", []],
  ofAnother: ["ambiguous", []],
  many: ["confirming", crowded.map(() => "unknown")],
  waiting: ["confirming", ["unknown"]],
  refused: ["conflict", ["conflict"]],
  failed: ["failed-safe", ["error"]],
  withoutChange: ["succeeded", ["succeeded"]],
  elsewhere: ["ambiguous", ["ambiguous"]],
  halfDone: ["ambiguous", ["ambiguous"]],
  withAGap: ["ambiguous", ["ambiguous"]],
  offers: ["succeeded", ["succeeded"]],
  capacity: ["ambiguous", ["ambiguous"]],
  ofAnotherSeller: ["ambiguous", ["ambiguous"]],
  misnamed: ["ambiguous", []],
  never: ["ambiguous", []],
} as const satisfies Readonly<Record<keyof typeof batches, readonly [string, readonly string[]]>>;
