import {
  recordRealtimeProjectionPatch,
  type RealtimeProjectionPatchChange,
} from "@chase-sets/platform-runtime/realtime";
import type { PlatformApiContextName } from "../../src/config";
import { composePlatformApiRealtimeTopicPolicies } from "../../src/realtime-composition";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { nativeHeaders, transport, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { must } from "./job-streams";
import { events, until, watchBoth, type Watched } from "./streams";

type Change = RealtimeProjectionPatchChange;
type Open = Readonly<Record<Side, Watched>>;

const topicPolicyManifest = composePlatformApiRealtimeTopicPolicies();
export const attention = "platform-operations:admin:operations-attention";
export const publicPath = (...topics: readonly string[]) =>
  `/public/events?${topics.map((topic) => `topic=${topic}`).join("&")}`;
export const accountPath = (page: string, account: string = accounts.owner) =>
  `/account/events?topic=account:${account}:${page}`;
export const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const upsert = (n: number, value: unknown = { n }): Change => ({
  op: "upsert",
  entity: "listing",
  id: `lst_${n}`,
  value,
});
export const summary = (of: string, n: number): Change => ({ op: "summary", entity: "listing", id: of, value: { n } });

let position = 0;

/** What a projection of a context stores for some topics, on both sides. */
export async function tell(
  { databases }: Bench,
  context: PlatformApiContextName,
  topics: readonly string[],
  changes: readonly Change[],
) {
  const sourceGlobalPosition = String((position += 1));
  const projection = "parity-projection";
  for (const side of sides)
    await recordRealtimeProjectionPatch(databases.on(side, context), {
      sourceGlobalPosition,
      projectionName: projection,
      patchKey: "parity",
      topics,
      topicPolicyManifest,
      patch: { kind: "projection.patch", context, projection, topics, changes },
    });
}

export const onBoth = (
  { databases }: Bench,
  context: PlatformApiContextName,
  sql: string,
  values: readonly unknown[] = [],
) => Promise.all(sides.map((side) => databases.on(side, context).query(sql, [...values])));

/** The patches a topic has, which are the same on both sides. */
export async function patchesOf({ databases }: Bench, context: PlatformApiContextName, topic: string) {
  const found = await databases
    .on("typescript", context)
    .query<{
      id: string;
    }>("SELECT outbox_id::text AS id FROM realtime_projection_outbox_topics WHERE topic = $1 ORDER BY outbox_id", [topic]);
  return found.rows.map((row) => row.id);
}

export const packed = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
export const cursorAt = (positions: Readonly<Record<string, string>>) => packed({ v: 1, positions });
export const from = (cursor: string) => ({ headers: { "last-event-id": cursor } });

/** The events of a stream, but for those behind the first that only say that it goes on. */
export const news = (stream: Pick<Watched, "text">) =>
  stream
    .text()
    .split("\n\n")
    .slice(0, -1)
    .filter((event, n) => n === 0 || !event.startsWith("event: heartbeat\n"));
/** One line of an event. */
export const line = (event: string, name: string) =>
  event
    .split("\n")
    .find((text) => text.startsWith(`${name}: `))
    ?.slice(name.length + 2) ?? "";
export const positionsOf = (event: string) =>
  JSON.parse(Buffer.from(line(event, "id"), "base64url").toString("utf8")) as unknown;

function sameHeaders({ compare }: Bench, name: string, { typescript, native }: Open) {
  const own: Readonly<Record<string, string>> = { ...nativeHeaders, ...typescript.headers };
  for (const header of new Set([...Object.keys(own), ...Object.keys(native.headers)]))
    if (!transport.has(header) && own[header] !== native.headers[header])
      compare.note(name, `header ${header}: ${own[header]} is ${native.headers[header]}`);
}

/** Leaves a stream on both sides once each has told `count` events, and compares them. */
export async function compared(bench: Bench, name: string, open: Open, count: number, withIds = true) {
  const { compare } = bench;
  const told = (side: Side) =>
    news(open[side])
      .map((event) => (withIds ? event : event.replace(/^id: .*$/mu, "id: (its own)")))
      .join("\n\n");
  const counts = () => sides.map((side) => news(open[side]).length);
  const all = await until(() => counts().every((many) => many >= count));
  must(bench, `${name}: events`, all, `not ${count}: ${counts().join()}`);
  for (const side of sides) open[side].leave();
  const texts = sides.map((side) => events({ text: told(side) }));
  compare.note(name, compare.twins.difference(texts[0]!, texts[1]!));
  const isAll = counts().every((many) => many <= count);
  const ids = sides.map((side) => news(open[side]).map((event) => JSON.stringify(positionsOf(event))));
  must(bench, `${name}: no more events`, isAll, `not ${count}: ${counts().join()}: ${ids.join(" | ")}`);
}

/** Opens a stream on both sides, to its first event. */
export async function begun(bench: Bench, name: string, ask: Ask): Promise<Open> {
  const open = await watchBoth(bench, ask);
  const statuses = sides.map((side) => open[side].status).join();
  must(bench, `${name}: open`, statuses === "200,200", statuses);
  must(bench, `${name}: its first event`, await until(() => sides.every((side) => news(open[side]).length > 0)));
  sameHeaders(bench, name, open);
  return open;
}

/** Follows a stream on both sides while something happens, to its `count`th event. */
export async function follow(
  bench: Bench,
  name: string,
  ask: Ask,
  count: number,
  happens: () => Promise<unknown> = async () => undefined,
  withIds = true,
) {
  const open = await begun(bench, name, ask);
  await happens();
  await compared(bench, name, open, count, withIds);
  return open;
}
