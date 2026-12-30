import { setTimeout as pause } from "node:timers/promises";
import type { Bench } from "./bench";
import { parityConfig } from "./config";
import { sides } from "./databases";
import { expected, unread as unreadable } from "./payments-reads";
import { documents, host, inForce, launch, policy, type Row } from "./public-presence-fixtures";
import { elsewhere, operator, paths, standing } from "./public-presence-reads";
import { ago, day } from "./times";

export const own = "public-presence";
export const tables = {
  signups: "public_presence_waitlist_signups",
  messages: "public_presence_promo_bar_messages",
  documents: "platform_policy_documents",
} as const;

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, own).query(sql, [...values]);
};
/** The TypeScript API reads a policy again only when what it knows of it is a second old. */
const forgotten = () => pause(1_100);
/** Puts hosts in front that have counted nobody yet. */
export const anew = (bench: Bench) => bench.waitForHandledEvents(parityConfig()!.handledEvents);

const gates = (change: Row) => ({ ...launch, operationsGates: { ...launch.operationsGates, ...change } });
const wave = (place: number, change: Row) => ({
  ...launch,
  waves: launch.waves.map((one, n) => (n === place - 1 ? { ...one, ...change } : one)),
});
const taking = (inviteCount: number) => ({ ...launch, waves: launch.waves.map((one) => ({ ...one, inviteCount })) });
/** What a document may hold, and what is then answered. */
const values: readonly (readonly [title: string, status: 200 | 400 | 500, value: unknown])[] = [
  ["a list", 400, []],
  ["a text", 400, "a"],
  ["nothing", 400, null],
  ["no waves", 400, { ...launch, waves: undefined }],
  ["two waves", 400, { ...launch, waves: launch.waves.slice(1) }],
  ["a wave that is none", 400, { ...launch, waves: [launch.waves[0], [], launch.waves[2]] }],
  ["the waves in another order", 400, { ...launch, waves: [...launch.waves].reverse() }],
  ["a fourth wave", 400, wave(3, { waveNumber: 4 })],
  ["a share nobody uses", 400, wave(1, { rolloutExposurePercent: 11 })],
  ["a share out of range", 400, wave(1, { rolloutExposurePercent: 0 })],
  ["a day that is none", 400, wave(2, { opensAt: "soon" })],
  ["no day", 400, wave(2, { opensAt: null })],
  ["a day without its time", 200, wave(2, { opensAt: "2026-08-07" })],
  ["a day no later than the one before", 400, wave(3, { opensAt: "2026-08-07T00:00:00.000Z" })],
  ["nobody", 400, wave(1, { inviteCount: 0 })],
  ["too many", 400, wave(1, { inviteCount: 100_001 })],
  ["half a person", 400, wave(1, { inviteCount: 1.5 })],
  ["a number without a text", 500, wave(1, { inviteCount: { toString: 1 } })],
  ["no gates", 400, { ...launch, operationsGates: [] }],
  ["a launch before the waves", 400, { ...launch, publicLaunchAt: "2026-08-01T00:00:00.000Z" }],
  ["no launch", 400, { ...launch, publicLaunchAt: "" }],
  ["no failures", 400, gates({ maxCheckoutFailureRatePercent: 0 })],
  ["every failure", 200, gates({ maxCheckoutFailureRatePercent: "1e2" })],
  ["too many failures", 400, gates({ maxCheckoutFailureRatePercent: 100.1 })],
  ["a gate that is a word", 400, gates({ requireNearRealTimeProjections: "true" })],
  ["no gate", 400, gates({ requireSupportWithinSoloOperatorCapacity: undefined })],
  ["as it was at launch", 200, launch],
];

/** What is in force changes, and with it how many each wave takes. */
export async function waves(bench: Bench) {
  const { compare, at } = bench;
  const change = (documentId: string, set: string, ...values: readonly unknown[]) =>
    everywhere(bench, `UPDATE ${tables.documents} SET ${set} WHERE document_id = $1`, [documentId, ...values]);
  const held = async (title: string, status: 200 | 400 | 500, first?: number) => {
    await forgotten();
    const { native } = await compare.same(`the waves with ${title}`, status, at(paths.metrics, operator));
    const told = native.json<{ wave_fill?: readonly Row[]; error?: Row }>();
    if (first !== undefined) expected(bench, title, native, () => told.wave_fill![0]!.capacity, first);
    if (status === 500) compare.note(title, told.error?.message === "Internal server error." ? null : "says why");
  };
  const { usual, before, next } = documents;
  for (const [title, status, value] of values) {
    await change(usual, "value = $2", JSON.stringify(value));
    await held(title, status);
  }
  await change(usual, "value = $2", JSON.stringify(inForce));
  await held("what was in force", 200, 16);
  // Of two that hold at one time the one that begins last does, then the one revised last, then the last by id.
  await change(before, "value = $2", JSON.stringify(taking(21)));
  await change(next, "value = $2", JSON.stringify(taking(22)));
  await held("one that began before", 200, 16);
  await change(next, "effective_from = $2", ago(day));
  await held("one that began since", 200, 22);
  await change(next, "effective_from = $2, updated_at = $3", ago(10 * day), ago(6 * day));
  await held("one revised before", 200, 16);
  await change(next, "updated_at = $2", ago(5 * day));
  await held("the last by its id", 200, 22);
  await change(next, "effective_until = $2", ago(1));
  await held("one that has ended", 200, 16);
  await change(usual, "status = 'inactive'");
  await held("one that was taken back", 200, 21);
  await everywhere(bench, `UPDATE ${tables.documents} SET status = 'inactive' WHERE policy_key = $1`, [policy]);
  await held("none", 200, 100);
  await change(usual, "status = 'active'");
  await held("the usual one again", 200, 16);
}

/** Rows nobody writes, and a character no text of the database holds. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  for (const query of ["role=%00", "interest=a%00", "search=%00a"])
    await unreadable(bench, `signups by ${query}`, at(`${paths.list}?${query}`, operator), 500);

  const seller = "signup_id = 'wls_shouting'";
  const { rows } = await bench.databases
    .on("native", own)
    .query<{ games: unknown }>(`SELECT games FROM ${tables.signups} WHERE ${seller}`);
  const sells = `UPDATE ${tables.signups} SET games = $1 WHERE ${seller}`;
  await everywhere(bench, sells, ["{}"]);
  await unreadable(bench, "a campaign with games that are none", at(paths.campaign, operator), 500);
  await compare.same("someone with games that are none", 200, at(`${paths.list}?search=shouting`, operator));
  await everywhere(bench, sells, [JSON.stringify(rows[0]!.games)]);
  await compare.same("the campaign again", 200, at(paths.campaign, operator));

  const message = (column: string) => `UPDATE ${tables.messages} SET ${column} = $1 WHERE id = 'pbm_first'`;
  for (const [time, typescript] of [
    ["infinity", 500],
    ["20000-01-01T00:00:00Z", 200],
  ] as const) {
    await everywhere(bench, message("ends_at"), [time]);
    await unreadable(bench, `a message until ${time}`, at(paths.bar, "nobody"), typescript);
    await unreadable(bench, `all messages with one until ${time}`, at(paths.messages, operator), typescript);
  }
  await everywhere(bench, message("ends_at"), [null]);
  await compare.same("all messages again", 200, at(paths.messages, operator));

  const submitted = `UPDATE ${tables.signups} SET submitted_at = $1 WHERE ${seller}`;
  await everywhere(bench, submitted, ["infinity"]);
  await unreadable(bench, "a line without an end", elsewhere(at(standing(host), "nobody")), 200);
  await everywhere(bench, submitted, [ago(day)]);
  await compare.same("the line again", 200, elsewhere(at(standing(host), "nobody")));
}
