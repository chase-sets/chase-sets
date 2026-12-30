import type { Bench } from "./bench";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { must, nobodyIsLeft } from "./job-streams";
import {
  begun,
  compared,
  cursorAt,
  follow,
  from,
  news,
  onBoth,
  packed,
  patchesOf,
  pause,
  publicPath,
  summary,
  tell,
  upsert,
} from "./realtime-patches";
import { until, watch } from "./streams";

type Change = Parameters<typeof tell>[3][number];

/** Where a page goes on, by what it says it had last. */
export async function cameBack(bench: Bench) {
  const topic = "listing:back";
  const path = publicPath(topic);
  for (let n = 0; n < 5; n += 1) await tell(bench, "discovery", [topic], [upsert(n)]);
  const ids = await patchesOf(bench, "discovery", topic);
  let stored = ids.length;
  const second = cursorAt({ discovery: ids[1]! });
  /** `missed` is how many it has not had when nothing else was stored since the first five, or none at all. */
  const goesOn = async (
    name: string,
    missed: "none" | "three" | "all",
    asked: Omit<Ask, "path">,
    query = "",
    withIds = true,
  ) => {
    const count = { none: 0, three: stored - 2, all: stored }[missed];
    const ask = bench.at(path + query, "nobody", asked);
    const later = () => tell(bench, "discovery", [topic], [upsert(stored)]);
    await follow(bench, `after ${name}`, ask, count + 2, later, withIds);
    stored += 1;
  };
  const empty = { headers: { "last-event-id": "" } };
  await goesOn("nothing", "none", {});
  await goesOn("an empty header", "none", empty);
  await goesOn("an empty header and a cursor", "none", empty, `&cursor=${second}`);
  await goesOn("the second", "three", from(second));
  await goesOn("a cursor", "three", {}, `&cursor=${second}`);
  await goesOn("a header and a cursor", "three", from(second), `&cursor=${cursorAt({ discovery: ids[3]! })}`);
  await goesOn("a cursor without a version", "three", from(packed({ discovery: ids[1]! })));
  await goesOn("a signed one", "three", from(packed({ v: 1, positions: { discovery: ids[1]! }, sig: "x" })));
  // One of the three fills its last group of letters, so what follows it is no padding.
  for (const other of ["", "a", "aa"]) {
    const longer = cursorAt({ discovery: ids[1]!, ...(other && { other }) });
    await goesOn(`a padded one${other && ` with ${other}`}`, "three", from(`${longer}==`));
  }
  // The TypeScript API repeats what it does not know in its first event.
  await goesOn("one of another context", "all", from(cursorAt({ inventory: ids[1]! })), "", false);
  for (const [name, cursor] of Object.entries({
    words: "nonsense",
    "what is no JSON": Buffer.from("{", "utf8").toString("base64url"),
    "a list": packed([ids[1]]),
    null: packed(null),
    "another version": packed({ v: 2, positions: { discovery: ids[1]! } }),
    "positions without a version": packed({ positions: { discovery: ids[1]! } }),
    "a version alone": packed({ v: 1 }),
    "a number": packed({ v: 1, positions: { discovery: Number(ids[1]) } }),
    "a leading zero": cursorAt({ discovery: `0${ids[1]!}` }),
    "a sign": cursorAt({ discovery: `-${ids[1]!}` }),
    zero: cursorAt({ discovery: "0" }),
  }))
    await goesOn(name, "all", from(cursor));

  // No patch can have this one. The TypeScript API then fails to read for as long as the stream is open.
  const beyond = from(cursorAt({ discovery: "9".repeat(19) }));
  const stream = await watch(bench.ports().native.front, bench.at(path, "nobody", beyond));
  const told = await until(() => news(stream).length === stored + 1);
  must(bench, "a position no patch can have", told, `${news(stream).length} events`);
  stream.leave();
  await nobodyIsLeft(bench);
}

/** Of a page that was away for long. */
export async function missedMuch(bench: Bench) {
  const { at } = bench;
  const start = from(cursorAt({ discovery: "0" }));
  const store = async (topic: string, count: number, change: (n: number) => Change) => {
    for (let n = 0; n < count; n += 1) await tell(bench, "discovery", [topic], [change(n)]);
  };
  const all = (name: string, topic: string, count: number, wait = 0) =>
    follow(bench, name, at(publicPath(topic), "nobody", start), count, async () => {
      await pause(wait);
      await tell(bench, "discovery", [topic], [upsert(1_000)]);
    });
  await store("listing:many", 250, upsert);
  await all("250 patches", "listing:many", 252);
  // The third hundred is too much: the page is to read everything again.
  await store("listing:more", 300, upsert);
  const open = await all("300 patches", "listing:more", 203, 4_000);
  must(bench, "300 patches: too much", open.native.text().includes('"reason":"replay-backpressure"'));
  // Of what sums a record up only the last in each hundred is told.
  await store("listing:sums", 130, (n) => summary(n % 2 ? "one" : "two", n));
  await all("130 summaries", "listing:sums", 6, 2_500);
  await tell(bench, "discovery", ["listing:some"], [summary("one", 1), upsert(1), summary("two", 1)]);
  await tell(bench, "discovery", ["listing:some"], [summary("one", 2)]);
  await tell(bench, "discovery", ["listing:some"], [summary("two", 2), summary("one", 3)]);
  await all("some summaries", "listing:some", 4, 1_500);
  // More than this host sends at once.
  await store("listing:large", 30, (n) => upsert(n, "é".repeat(30_000)));
  await all("large patches", "listing:large", 32);
  await nobodyIsLeft(bench);
}

/** Patches are kept for a day. A page that needs one of before is to read everything again. */
export async function missedForGood(bench: Bench) {
  const { at } = bench;
  const topic = "listing:gone";
  for (const n of [1, 2]) await tell(bench, "discovery", [topic], [upsert(n)]);
  const [first, second] = await patchesOf(bench, "discovery", topic);
  await onBoth(bench, "discovery", "DELETE FROM realtime_projection_outbox WHERE outbox_id = ANY($1::bigint[])", [
    [first, second],
  ]);
  const cleaned = (through: string) =>
    onBoth(
      bench,
      "discovery",
      `INSERT INTO realtime_projection_outbox_retention (singleton, pruned_through_outbox_id, updated_at)
        VALUES (true, $1, now()) ON CONFLICT (singleton) DO UPDATE SET pruned_through_outbox_id = $1`,
      [through],
    );
  await cleaned(second!);
  await tell(bench, "discovery", ["listing:other"], [upsert(1)]);
  const page = (after: string) => at(publicPath(topic), "nobody", from(cursorAt({ discovery: after })));
  const later = () => tell(bench, "discovery", [topic], [upsert(3)]);
  const open = await follow(bench, "all of it gone", page(first!), 3, async () => {
    await pause(2_000);
    await later();
  });
  must(bench, "all of it gone: read again", open.native.text().includes('"reason":"cursor-expired"'));
  await follow(bench, "some of it gone", page(first!), 3, async () => {
    await pause(2_000);
    await later();
  });
  await follow(bench, "the last that is gone", page(second!), 4, later);

  // One whose time is over is not told, though it is still there.
  await tell(bench, "discovery", ["listing:over"], [upsert(1)]);
  const [over] = await patchesOf(bench, "discovery", "listing:over");
  const past = "UPDATE realtime_projection_outbox SET expires_at = now() WHERE outbox_id = $1";
  await onBoth(bench, "discovery", past, [over]);
  const since = from(cursorAt({ discovery: second! }));
  await follow(bench, "a patch that is over", at(publicPath("listing:over"), "nobody", since), 2, () =>
    tell(bench, "discovery", ["listing:over"], [upsert(2)]),
  );

  // Nothing was ever told of this topic, and what others were told goes while a page listens.
  await follow(bench, "a silent topic", at(publicPath("listing:silent"), "nobody"), 3, async () => {
    await tell(bench, "discovery", ["listing:other"], [upsert(1)]);
    await cleaned((await patchesOf(bench, "discovery", "listing:other")).at(-1)!);
    await pause(3_000);
    await tell(bench, "discovery", ["listing:silent"], [upsert(1)]);
  });

  // The newest patch that is left may be older than one that is gone. The TypeScript API then says so every
  // second, because it goes on from the newest.
  const [silent] = await patchesOf(bench, "discovery", "listing:silent");
  await cleaned(String(Number(silent) + 5));
  for (const [name, after, count] of [
    ["at the newest", {}, 1],
    ["behind the newest", from(cursorAt({ discovery: silent! })), 2],
  ] as const) {
    const stream = await watch(bench.ports().native.front, at(publicPath("listing:never"), "nobody", after));
    await pause(3_000);
    must(bench, `${name} and before what is gone`, news(stream).length === count, `${news(stream).length} events`);
    stream.leave();
  }
  await cleaned(silent!);
  await nobodyIsLeft(bench);
}

/** What is stored and is no patch is passed over. */
export async function unread(bench: Bench) {
  const topic = "listing:unread";
  const change = upsert(1);
  const patch = { kind: "projection.patch", context: "discovery", projection: "p", topics: [topic], changes: [change] };
  const removed = { op: "remove", entity: "listing", id: "lst_1" };
  for (const odd of [
    {},
    [],
    null,
    { ...patch, kind: "sync.required" },
    { ...patch, context: "" },
    { ...patch, projection: 1 },
    { ...patch, topics: [""] },
    { ...patch, topics: topic },
    { ...patch, topics: [] },
    { ...patch, changes: [] },
    { ...patch, changes: {} },
    { ...patch, changes: [change, { ...change, op: "add" }] },
    { ...patch, changes: [{ ...change, id: "" }] },
    { ...patch, changes: [{ ...change, entity: null }] },
    { ...patch, changes: [{ ...removed, op: "upsert" }] },
    { ...patch, changes: [{ ...removed, value: 1 }], more: { odd: true } },
  ]) {
    await tell(bench, "discovery", [topic], [change]);
    const last = (await patchesOf(bench, "discovery", topic)).at(-1);
    const write = "UPDATE realtime_projection_outbox SET payload_json = $2 WHERE outbox_id = $1";
    await onBoth(bench, "discovery", write, [last, JSON.stringify(odd)]);
  }
  await tell(bench, "discovery", [topic], [upsert(2)]);
  const start = from(cursorAt({ discovery: "0" }));
  const open = await begun(bench, "odd patches", bench.at(publicPath(topic), "nobody", start));
  const isTold = (side: Side) => open[side].text().includes('"id":"lst_2"');
  must(bench, "odd patches: the one behind them", await until(() => sides.every(isTold)));
  await compared(bench, "odd patches", open, news(open.typescript).length);
  await nobodyIsLeft(bench);
}
