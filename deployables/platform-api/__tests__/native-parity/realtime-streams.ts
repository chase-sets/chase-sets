import type { Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import { must, nobodyIsLeft } from "./job-streams";
import {
  accountPath,
  attention,
  begun,
  compared,
  cursorAt,
  follow,
  from,
  line,
  news,
  patchesOf,
  pause,
  positionsOf,
  publicPath,
  summary,
  tell,
  upsert,
} from "./realtime-patches";
import { until, watch, watchBoth } from "./streams";

/** Whoever may listen to a topic may on both sides, and is told the same first. */
export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  await tell(bench, "discovery", ["public:market"], [upsert(1)]);
  await tell(bench, "marketplace", [`account:${accounts.owner}:offers`], [upsert(1)]);
  const paths = {
    market: publicPath("public:market"),
    entities: "/public/events?topics=item:cat_1,public-account:acc_1&topic=listing:lst_1",
    catalog: publicPath("catalog:admin:fields", "public:market"),
    attention: publicPath(attention),
    listings: accountPath("listings"),
    offers: accountPath("offers"),
    matches: accountPath("offer-matches"),
    others: accountPath("offers", accounts.stranger),
  };
  const may = Object.fromEntries(Object.keys(paths).map((kind) => [kind, [] as string[]]));
  for (const caller of Object.keys(fixture.callers) as CallerName[])
    for (const [kind, path] of Object.entries(paths)) {
      const name = `${kind} for ${caller}`;
      const open = await watchBoth(bench, at(path, caller));
      if (sides.every((side) => open[side].status === 200)) {
        may[kind]!.push(caller);
        await compared(bench, name, open, 1);
        await nobodyIsLeft(bench);
        continue;
      }
      for (const side of sides) open[side].leave();
      await compare.same(name, 403, at(path, caller));
      await compare.same(`the head of ${name}`, 403, at(path, caller, { method: "HEAD" }));
    }
  const all = Object.keys(fixture.callers).length;
  const told = JSON.stringify(may);
  const isFor = (kind: keyof typeof paths, caller: CallerName) => may[kind]!.includes(caller);
  must(bench, "the public topics", may.market!.length === all && may.entities!.length === all, told);
  must(bench, "the staff's topics", isFor("catalog", "platform admin") && isFor("attention", "platform admin"), told);
  must(bench, "the staff's topics for others", !isFor("catalog", "owner") && !isFor("attention", "nobody"), told);
  for (const kind of ["listings", "offers", "matches"] as const)
    must(
      bench,
      `an account's ${kind}`,
      isFor(kind, "owner") && !isFor(kind, "stranger") && !isFor(kind, "nobody"),
      told,
    );
  must(bench, "another account's topics", may.others!.join() === "stranger", told);
}

export async function refused(bench: Bench) {
  const { compare, at } = bench;
  const many = (count: number) => Array.from({ length: count }, (_, n) => `item:cat_${n}`);
  for (const [name, topics] of Object.entries({
    "no topic": "",
    "an empty topic": "topic=&topics=,%20",
    "a topic nobody has": "topic=item:cat_1&topic=orders:1",
    "an item without a name": "topic=item:",
    "an odd item": "topic=item:%C3%A9",
    "a name that is too long": `topic=item:${"a".repeat(129)}`,
    "seventeen topics": publicPath(...many(17)).split("?")[1]!,
    "a page nobody has": "topic=catalog:admin:everything",
    "an account's topic and another": `topic=account:${accounts.owner}:offers&topic=item:cat_1`,
  }))
    for (const route of ["public", "account"])
      await compare.same(`${name} on ${route}`, 403, at(`/${route}/events?${topics}`, "owner"));
  const swapped = accountPath("offers").replace("/account/", "/public/");
  await compare.same("an account's topic on the public route", 403, at(swapped, "owner"));
  await compare.same("a public topic on an account's", 403, at("/account/events?topic=public:market", "owner"));
  await follow(bench, "sixteen topics, each twice", at(publicPath(...many(16), ...many(16)), "nobody"), 1);
  const head = await compare.alone("the head", "native", at(publicPath("public:market"), "nobody", { method: "HEAD" }));
  must(bench, "the head of a stream", head.status === 200 && head.text === "", `is ${head.status}`);
  await nobodyIsLeft(bench);
}

/** A page is told what changes on it, and nothing else. */
export async function live(bench: Bench) {
  const { at } = bench;
  const words = 'It says:\n\n"id: 7"\r\n<b>é</b> 🐉\u2028\u2029\\ \u0000\u001f';
  const value = { words, amount: "1.10", ratio: 1e21, none: null, list: [1, 2.5] };
  for (const [context, topic, path, by] of [
    ["discovery", "listing:live", publicPath("listing:live"), "nobody"],
    ["discovery", "public:market", publicPath("public:market"), "viewer"],
    ["marketplace", `account:${accounts.owner}:offers`, accountPath("offers"), "owner"],
    ["catalog", "catalog:admin:fields", publicPath("catalog:admin:fields"), "platform admin"],
    ["platform-operations", attention, publicPath(attention), "platform admin"],
  ] as const) {
    await tell(bench, context, [topic], [upsert(0)]);
    await follow(bench, `live: ${topic}`, at(path, by), 6, async () => {
      await tell(bench, context, [topic], [upsert(1, value)]);
      await pause(1_500);
      await tell(bench, context, [topic], [{ op: "remove", entity: "listing", id: "lst_1" }, summary("of", 1)]);
      if (context === "discovery") await tell(bench, context, ["listing:another"], [upsert(99)]);
      await pause(1_500);
      await tell(bench, context, [topic], [upsert(2, null), upsert(3, [])]);
      await tell(bench, context, [topic], [upsert(4, words)]);
      await tell(bench, context, [topic], [upsert(5, false)]);
    });
  }
  await nobodyIsLeft(bench);
}

/** Discovery and Pricing both tell what happens to an item. */
export async function twoStores(bench: Bench) {
  const { at } = bench;
  const topic = "item:two";
  const path = publicPath(topic);
  await tell(bench, "pricing", [topic], [upsert(1)]);
  await tell(bench, "discovery", [topic], [upsert(2)]);
  await follow(bench, "two contexts, one after the other", at(path, "nobody"), 4, async () => {
    for (const context of ["pricing", "discovery", "pricing"] as const) {
      await tell(bench, context, [topic], [upsert(3, context)]);
      await pause(2_000);
    }
  });
  const last = async (context: "discovery" | "pricing") => (await patchesOf(bench, context, topic)).at(-1)!;
  const start = from(cursorAt({ discovery: await last("discovery"), pricing: await last("pricing") }));
  for (const context of ["pricing", "discovery", "pricing", "discovery"] as const)
    await tell(bench, context, [topic], [upsert(4, context)]);
  const open = await begun(bench, "two contexts at once", at(path, "nobody", start));
  await compared(bench, "two contexts at once", open, 5, false);
  const told = { typescript: news(open.typescript), native: news(open.native) };
  const end = (side: Side) => JSON.stringify(positionsOf(told[side].at(-1)!));
  must(bench, "two contexts at once: its end", end("typescript") === end("native"), end("native"));
  // Cut off behind any of them, a page is told the others when it comes back.
  const data = (all: readonly string[]) => all.slice(1).map((event) => line(event, "data"));
  for (const [n, event] of told.native.entries()) {
    const again = await watch(bench.ports().native.front, at(path, "nobody", from(line(event, "id"))));
    const rest = data(told.native).slice(n);
    must(bench, `the rest behind event ${n}`, await until(() => news(again).length === rest.length + 1));
    must(bench, `what it is behind event ${n}`, data(news(again)).join() === rest.join());
    again.leave();
  }
  // One of the two is named and the other is told from its beginning.
  const known = from(cursorAt({ pricing: await last("pricing") }));
  const ofDiscovery = (await patchesOf(bench, "discovery", topic)).length;
  await follow(bench, "one context's place", at(path, "nobody", known), ofDiscovery + 2, () =>
    tell(bench, "pricing", [topic], [upsert(5)]),
  );
  await nobodyIsLeft(bench);
}

/** A page is told every 15 seconds that its stream is alive. */
export async function quiet(bench: Bench) {
  const open = await begun(bench, "a quiet page", bench.at(publicPath("listing:quiet"), "nobody"));
  const beats = () => sides.map((side) => open[side].text().split("event: heartbeat\n").length - 1);
  await pause(10_000);
  must(bench, "a quiet page after 10 seconds", beats().join() === "1,1", beats().join());
  must(bench, "a quiet page after 15", await until(() => beats().join() === "2,2"), beats().join());
  await compared(bench, "a quiet page", open, 1);
  await nobodyIsLeft(bench);
}
