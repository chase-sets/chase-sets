import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { contextOf } from "./marketplace-histories";
import { eligible } from "./marketplace-reviews";
import type { Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";
import { day } from "./times";

const { owner, stranger } = accounts;
export const context = "marketplace";
/** When what is told here had happened. */
export const then = "2026-12-20T10:00:00.000Z";

/** How many orders, reviews and attempts were made here. Each has a number of its own. */
let made = 0;
const next = () => (made += 1);
/** What a caller calls a change, the same in every run. */
const attemptAt = (n: number) => `parity-attempt-of-reviews-${String(n).padStart(4, "0")}`;
export const attempt = () => attemptAt(next());
/** Every one that was used so far. */
export const attempts = () => Array.from({ length: made }, (_, index) => attemptAt(index + 1));
export const align = (bench: Bench) => strikes.align(bench);
export const events = (bench: Bench) => strikes.stored(bench);

/** The id each side gave what it stored. */
export type Ids = Readonly<Record<Side, string>>;
export const both = (one: string): Ids => ({ typescript: one, native: one });
export const idsOf = ({ typescript, native }: Answers): Ids => ({
  typescript: String(typescript.json<Row>().id),
  native: String(native.json<Row>().id),
});

export const submit = ({ at }: Bench, body: unknown, caller: CallerName = "stranger") =>
  at("/reviews", caller, { method: "POST", body });
/** A change of a review that is there, or a report of it. */
export const change =
  ({ at }: Bench, ids: Ids, step: "update" | "withdraw" | "reply" | "report", caller: CallerName, body?: unknown) =>
  (side: Side): Ask =>
    at(`/reviews/${ids[side]}/${step}`, caller, { method: "POST", ...(body === undefined ? {} : { body }) });

/** What the buyer says of an order. */
export const praise = (order: string, more: Row = {}) => ({
  attemptId: attempt(),
  orderId: order,
  subjectAccountId: owner,
  rating: 5,
  feedback: "Packed with care.",
  ...more,
});
/** What the seller says of it. */
export const thanks = (order: string, more: Row = {}) => praise(order, { subjectAccountId: stranger, ...more });
export const answer = (feedback: unknown = "Thank you.") => ({ attemptId: attempt(), feedback });

/** An order of its own that both sides of it may review. */
export async function ordered({ databases }: Bench, more: Row = {}): Promise<string> {
  const order = id("ord", 5_000 + next());
  for (const row of eligible(order, day, more))
    for (const side of sides) await insert(databases.on(side, context), "marketplace_review_eligibility_pages", row);
  return order;
}

/** Stores events on both sides, as somebody else does. */
export async function tell(
  { databases }: Bench,
  streamId: string,
  told: readonly (readonly [eventType: string, payload: Row])[],
  version = 0,
  on: readonly Side[] = sides,
  user?: Parameters<typeof contextOf>[1],
) {
  for (const side of on) {
    const store = createPostgresEventStore({ pool: databases.on(side, context) });
    await store.appendToStream({
      streamId,
      expectedVersion: version === 0 ? "no_stream" : version,
      context: contextOf(stranger, user),
      events: told.map(([eventType, payload]) => ({ eventType, payload })),
    } as unknown as Parameters<typeof store.appendToStream>[0]);
  }
}

/** An event of a review, by the last part of its name. */
export type Told = readonly [kind: string, payload?: Row];
export const tellReview = (bench: Bench, one: string, told: readonly Told[], version = 0) =>
  tell(
    bench,
    `marketplace.review-${one}`,
    told.map(([kind, payload]) => [`marketplace.review.${kind}`, { reviewId: one, ...payload }] as const),
    version,
  );
export const revealed: Told = ["revealed", { revealedAt: then, reason: "counterpart-submitted" }];
export const byOperator = { operatorUserId: id("usr", 9), reason: "Not about the order." };
export const taken: Told = ["withdrawn", { withdrawnAt: then, actorType: "operator", ...byOperator }];

/** A review of the stranger's with these events after its first. Its page is what the projection makes of them. */
export async function reviewOf(bench: Bench, told: readonly Told[], origin: Row = {}): Promise<string> {
  const one = id("rev", 5_000 + next());
  const first = {
    orderId: id("ord", 5_000 + next()),
    authorAccountId: stranger,
    subjectAccountId: owner,
    authorRole: "buyer",
    rating: 4,
    feedback: "As it was.",
    submittedAt: then,
    reviewWindowExpiresAt: "2027-02-20T10:00:00.000Z",
    ...origin,
  };
  await tellReview(bench, one, [["submitted", first], ...told]);
  return one;
}

/** What the native side says is so of what it answered. */
export function says({ compare }: Bench, name: string, { native }: Answers, right: Row) {
  const is = native.json<Row>();
  for (const [part, value] of Object.entries(right))
    compare.note(name, JSON.stringify(is[part]) === JSON.stringify(value) ? null : `${part} is ${String(is[part])}`);
}

/** Refused by both, with this code or these words. */
export async function refused(
  bench: Bench,
  name: string,
  reason: string,
  ask: Parameters<Bench["compare"]["same"]>[2],
  { door = "front", status = 400, relayed }: Readonly<{ door?: Door; status?: number; relayed?: boolean }> = {},
) {
  const { native } = await bench.compare.same(name, status, ask, { door, relayed });
  const { error } = native.json<{ error?: Readonly<{ code: string; message: string }> }>();
  const is = reason.includes(" ") ? error?.message : error?.code;
  bench.compare.note(name, is === reason ? null : `is told ${native.text}`);
}

const notRead = "We couldn't read this request, so nothing was changed. Check it and try again.";
/** Why a body is refused that would be refused for this reason if it named no fields. */
export function whyNot(body: unknown, reason: string): string {
  return typeof body === "string" && !["", "{}"].includes(body) ? notRead : reason;
}

/** Refused by both, there in the words of a library or as a failure and here in words of our own. */
export async function unread({ compare }: Bench, name: string, ask: Ask, typescript: number, words = notRead) {
  await compare.alone(name, "typescript", ask, "front", typescript);
  const { json, text } = await compare.alone(name, "native", ask, "front", 400);
  const { code, message } = json<{ error: Readonly<{ code: string; message: string }> }>().error;
  const isTold = code === "validation_failed" && message === words;
  compare.note(name, isTold ? null : `is told ${text}`);
}

/** Runs one change, which stores this many events. */
export async function storing<Result>(
  bench: Bench,
  name: string,
  count: number,
  run: () => Promise<Result>,
): Promise<Result> {
  const before = await events(bench);
  const result = await run();
  const more = (await events(bench)) - before;
  bench.compare.note(name, more === count ? null : `stored ${more} events, not ${count}`);
  return result;
}

/** The place of the last event there is. */
export async function last({ databases }: Bench) {
  const { rows } = await databases
    .on("native", context)
    .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events");
  return Number(rows[0]!.last);
}

export const doors = [
  ["front", "back"],
  ["back", "front"],
] as const satisfies readonly (readonly [Door, Door])[];
