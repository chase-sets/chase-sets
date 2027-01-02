import { atOnce, type Bench } from "./bench";
import { id, type CallerName } from "./callers";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { carts } from "./discovery-search";
import { searched } from "./discovery-search-fixtures";
import { replies } from "./voyage";

type Found = Readonly<{
  items: readonly Readonly<{ catalog_item_id: string }>[];
  total: number | null;
  lexicalCount: number | null;
  nextCursor: string | null;
  retrievalMode: string;
  cursorRestarted?: true;
  interpretation?: Readonly<{ remainingQuery: string }>;
}>;

export const find = (query = "") => `/items?${query}`;
const events = "SELECT count(*) FROM event_store_events WHERE event_type = 'discovery.search-session.started'";

/** Runs one statement on the discovery database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "discovery").query(sql);
};

/** What the provider was asked, which is the same of both hosts, and nothing by the host behind. */
function asked({ compare, voyage }: Bench, name: string, times?: number) {
  const [typescript, native, behind] = [voyage.asked("typescript"), voyage.asked("native"), voyage.asked("behind")];
  const counts = [typescript.length, native.length, behind.length].join();
  const wanted = times ?? typescript.length;
  compare.note(`${name}: asked`, counts === `${wanted},${wanted},0` ? null : `${counts}, not ${wanted}`);
  for (const [n, one] of typescript.entries()) {
    const other = native[n];
    const isSame =
      other?.type === one.type &&
      other?.authorization === one.authorization &&
      JSON.stringify(JSON.parse(other?.body ?? "null")) === JSON.stringify(JSON.parse(one.body));
    compare.note(`${name}: asked for`, isSame ? null : "is not the same");
  }
}

/** One search on both sides: how it was found, how many there are on the page, and how often the provider was asked. */
async function finds(bench: Bench, query: string, wanted: string, times = 0) {
  const { compare, at } = bench;
  const name = `a search for ${query.slice(0, 70)}`;
  const { native } = await compare.same(name, 200, at(find(query), "nobody"));
  asked(bench, name, times);
  if (native.status !== 200) return null;
  const found = native.json<Found>();
  const told = [
    found.retrievalMode,
    found.items.length,
    ...(found.interpretation ? [found.interpretation.remainingQuery] : []),
  ].join();
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
  return found;
}

/** Each way a search is answered. */
export async function modes(bench: Bench) {
  for (const [query, wanted, times] of [
    ["", "lexical,50", 0],
    ["tag=mouse&includeTotal=true", "lexical,1", 0],
    // Two that say it, and what is nearest to its meaning.
    ["search=pikachu", "rescue,4", 1],
    ["search=+PIKACHU++&includeTotal=true", "rescue,4", 0],
    ["search=pikachu&category=pokemon", "rescue,2", 0],
    ["search=pikachu&sort=relevance&limit=1", "rescue,4", 0],
    ["search=pikachu&sort=newest", "lexical,2", 0],
    ["search=pikachu&interpreted", "lexical,2", 0],
    ["search=pikachu&offset=1", "rescue,4", 0],
    ["search=many", "lexical,50", 0],
    ["search=zard", "rescue,4", 1],
    // By the set's code and the card's number.
    ["search=cel+020", "structured,1", 0],
    ["search=cel+020/189&language=ja", "lexical,0", 0],
    ["search=020/189", "lexical,1", 0],
    // Written wrongly, or not to the end.
    ["search=pikachoo", "corrected,2", 0],
    ["search=charizrad&limit=99", "corrected,1", 0],
    ["search=wartor", "corrected,1", 0],
    // With words that are filters.
    ["search=lonely+mint", "lexical,1,lonely", 0],
    ["search=lonelyy+psa+10", "corrected,1,lonelyy", 0],
    ["search=mint+japanese", "rescue,4", 1],
  ] as const)
    await finds(bench, query, wanted, times);
  await bench.compare.same("a search with a zero", 500, bench.at(find("search=a%00b"), "nobody"));
}

/** Every filter and every sort a cart's preview takes, and what is odd about a page. */
export async function filters(bench: Bench) {
  const { compare, at } = bench;
  const queries = new Set(carts.map(([query]) => query.replace(/^search=pikachu&sort=relevance.*/u, "")));
  for (const query of queries)
    for (const total of ["", "&includeTotal=true"])
      await compare.same(`a search of ${query.slice(0, 70)}${total}`, 200, at(find(query + total), "nobody"));
  for (const query of [
    ...["0", "-1", "1", "50", "99", "101", "ten", "2junk", "", "9".repeat(400)].map((n) => `tag=many&limit=${n}`),
    ...["0", "-1", "7", "300", "ten", "3junk", "9".repeat(400)].map((n) => `tag=many&limit=2&offset=${n}`),
    ...["x", "", "e30", "bnVsbA", "WzFd"].map((cursor) => `tag=many&limit=2&offset=3&cursor=${cursor}`),
    ...["x", "e30"].map((cursor) => `search=many&limit=2&offset=3&cursor=${cursor}`),
    "sort=odd&tag=fire",
    "status=draft",
    "l%69mit=1&limit=3",
    "search=%ZZ+many",
  ])
    await compare.same(`a page of ${query.slice(0, 70)}`, 200, at(find(query), "nobody"));
  asked(bench, "filters");
}

/** Pages, each after the one before it, also with the cursor that the other host gave. */
export async function pages(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, least] of [
    ["tag=many&limit=50", 6],
    ["search=many&limit=50", 6],
    ["search=many+3&limit=9", 5],
    ["tag=many&sort=title_asc&limit=50", 6],
    ["tag=many&sort=title_desc&limit=50", 6],
    ["tag=many&sort=newest&limit=50", 6],
    ["tag=many&sort=price_asc&limit=50", 6],
    ["category=pokemon&sort=price_asc&limit=1", 5],
    ["category=pokemon&sort=price_desc&limit=2", 3],
    ["dimension.dim_form=opt_raw&sort=price_asc&limit=1", 2],
    ["dimension.dim_form=opt_raw&sort=price_desc&limit=1", 2],
  ] as const) {
    let next: Readonly<Record<Side, string | null>> | null = null;
    const seen = new Set<string>();
    let [page, count] = [0, 0];
    for (; page < 12; page += 1) {
      const cursors: Readonly<Record<Side, string | null>> | null = next;
      const ask = (side: Side): Ask => {
        // Every second time each host goes on from what the other one said.
        const from = page % 2 ? side : sides.find((other) => other !== side)!;
        return at(find(cursors ? `${query}&cursor=${cursors[from]}` : query), "nobody");
      };
      const { typescript, native } = await compare.same(`page ${page} of ${query}`, 200, ask);
      if (typescript.status !== 200 || native.status !== 200) break;
      const found = native.json<Found>();
      for (const { catalog_item_id: item } of found.items) seen.add(item);
      count += found.items.length;
      next = { typescript: typescript.json<Found>().nextCursor, native: found.nextCursor };
      if (!next.native) break;
    }
    const isRight = page + 1 >= least && page < 12 && seen.size === count;
    compare.note(`the pages of ${query}`, isRight ? null : `${page + 1} pages of ${seen.size} items, ${count} told`);
    if (!next?.native) continue;
  }
  // A cursor of another order starts over.
  const first = await compare.alone("a page", "native", at(find("tag=many&limit=2"), "nobody"), "front", 200);
  const cursor = first.json<Found>().nextCursor;
  for (const query of [`search=many&limit=2&cursor=${cursor}`, `tag=many&sort=price_asc&limit=2&cursor=${cursor}`])
    await compare.same("a page after one of another order", 200, at(find(query), "nobody"));
  asked(bench, "pages", 0);
}

/** A provider that does not answer, or answers something else: what the words themselves find is told. */
export async function provider(bench: Bench) {
  const { compare, at } = bench;
  for (const word of Object.keys(replies)) {
    const [isNear, isKept] = [["zzlate", "zzlong"].includes(word), ["zzlate", "zzlong", "zzfar"].includes(word)];
    const wanted = isNear ? "rescue,4" : "lexical,0";
    await finds(bench, `search=${word}`, wanted, 1);
    // What did not come is asked for again, and what came is kept.
    await finds(bench, `search=${word.toUpperCase()}`, wanted, isKept ? 0 : 1);
  }
  const together = "many searches for the same";
  const ask = at(find("search=zzlate+together"), "nobody");
  const answers = await Promise.all(Array.from({ length: 6 }, () => compare.same(together, 200, ask)));
  const found = new Set(answers.map(({ native }) => native.json<Found>().retrievalMode));
  compare.note(together, [...found].join() === "rescue" ? null : `are ${[...found].join()}`);
  asked(bench, together, 1);

  await everywhere(bench, "ALTER TABLE discovery_search_items RENAME COLUMN search_embedding TO embedding_away");
  await finds(bench, "search=pikachu&tag=mouse", "lexical,1");
  await everywhere(bench, "ALTER TABLE discovery_search_items RENAME COLUMN embedding_away TO search_embedding");
  await finds(bench, "search=pikachu&tag=mouse", "lexical,1");
}

const started = async ({ databases }: Bench, side: Side) =>
  Number((await databases.on(side, "discovery").query<{ count: string }>(events)).rows[0]!.count);

/** That somebody signed in searches is kept, once for each session. */
export async function sessions(bench: Bench) {
  const { compare, fixture, at } = bench;
  const search = (caller: CallerName) => at(find("tag=mouse"), caller);
  const holds = async (name: string, expected: number) => {
    for (const side of sides) {
      const found = await started(bench, side);
      compare.note(name, found === expected ? null : `${found} on the ${side} side, not ${expected}`);
    }
  };
  await holds("searches before anyone signed in", 0);
  // It cannot be kept, and the search is answered.
  await everywhere(bench, "ALTER TABLE event_store_streams RENAME TO event_store_streams_away");
  await compare.same("a search that is not kept", 200, search("manager"));
  await everywhere(bench, "ALTER TABLE event_store_streams_away RENAME TO event_store_streams");
  await holds("a search that is not kept", 0);
  const doors = ["front", "back", "front"] as const satisfies readonly Door[];
  for (const [n, caller] of (["manager", "viewer"] as const).entries())
    for (const door of n ? [...doors].reverse() : (["back", "front", "back"] as const)) {
      // The host behind is the TypeScript API.
      await compare.same(`a search of ${caller} at the ${door}`, 200, search(caller), { door });
      await holds(`the search of ${caller}`, n + 1);
    }
  for (const caller of ["nobody", "agent", "revoked session", "unknown session"] as const)
    await compare.same(`a search of ${caller}`, 200, search(caller));
  await holds("a search without a session", 2);
  await compare.same("a search of a checkout guest", 200, search("checkout guest"));
  await holds("a search of a checkout guest", 3);
  for (const method of ["GET", "HEAD"])
    for (const caller of Object.keys(fixture.callers) as CallerName[])
      await compare.same(`${method} of a search by ${caller}`, 200, { ...search(caller), method });
  const all = await started(bench, "native");
  compare.note("the searches of everyone", all > 4 ? null : `are ${all}`);
  await holds("the searches of everyone", all);
}

/** Many at once by one person whose session is not known yet, half of them at either host. */
export async function crowds(bench: Bench) {
  const { databases, compare, at } = bench;
  const native = databases.on("native", "discovery");
  await native.query("DELETE FROM event_store_events WHERE event_type = 'discovery.search-session.started'");
  await native.query("DELETE FROM event_store_streams WHERE stream_id LIKE 'discovery.search-session-%'");
  const asks = Array.from({ length: 16 }, () => at(find("tag=mouse"), "owner"));
  await atOnce(bench, "searches at once", [200], asks);
  const kept = await started(bench, "native");
  compare.note("searches at once", kept === 1 ? null : `are kept ${kept} times`);
}

/** Each search counts its own filters, with no more connections than staging's host has, and with one. */
export async function few(bench: Bench) {
  const { at, restart } = bench;
  for (const connections of ["2", "1"]) {
    await restart({ DATABASE_POOL_MAX: connections });
    const asks = Array.from({ length: 12 }, (_, n) => at(find(`search=pikachu&priceMin=${n + 1}`), "nobody"));
    await atOnce(bench, `searches at once over ${connections}`, [200], asks);
  }
  await restart();
}

/** What the host needs for it. */
export async function settings(bench: Bench) {
  const { compare, at, native, restart } = bench;
  const relay = { relayed: true };
  const search = at(find("search=pikachu&tag=mouse"), "nobody");
  for (const [name, setting] of [
    ["without a key", { VOYAGE_API_KEY: "" }],
    ["with a limit nobody can read", { DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS: "soon" }],
    ["that is handed back", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/items" }],
  ] as const) {
    await restart(setting);
    await compare.same(`a search ${name}`, 200, search, relay);
    await compare.same(`a cart ${name}`, 200, at("/items/bulk-cart-preview?tag=mouse", "nobody"));
    const isTold = native().log().includes("platform-api.native.handed-back");
    compare.note(`the log ${name}`, isTold === !("PLATFORM_API_NATIVE_EXCEPT" in setting) ? null : "is not right");
  }
  bench.voyage.asked("typescript");
  bench.voyage.asked("behind");
  for (const name of ["DISCOVERY_SEARCH_EMBEDDINGS", "DISCOVERY_SEARCH_RESCUE"]) {
    await restart({ [name]: "off", VOYAGE_API_KEY: "" });
    const answer = await compare.alone(`a search with ${name} off`, "native", at(find("search=pikachu"), "nobody"));
    const found = answer.json<Found>();
    const told = [found.retrievalMode, found.items.length].join();
    compare.note(`a search with ${name} off`, told === "lexical,2" ? null : `is ${told}`);
    compare.note(name, bench.voyage.asked("native").length === 0 ? null : "asked");
  }
  await restart();
}

/** What nobody can read fails the search on both sides. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  await everywhere(
    bench,
    `UPDATE discovery_search_items SET category_slugs = '"odd"' WHERE catalog_item_id = '${id("cit", searched.odd)}'`,
  );
  // Nobody has searched for it yet, so the counts are not kept.
  const uncounted = at(find("blueprintId=bpr_seed_magic_card_print"), "nobody");
  await compare.same("a search among categories that are no list", 500, uncounted);
  await everywhere(
    bench,
    `UPDATE discovery_search_items SET category_slugs = '["odd"]' WHERE catalog_item_id = '${id("cit", searched.odd)}'`,
  );
  const price = (value: string) =>
    everywhere(
      bench,
      `UPDATE discovery_market_listings SET price_amount = '${value}' WHERE listing_id = '${id("lst", 401)}'`,
    );
  await price("call me");
  await compare.same("a search with a price that is no number", 500, at(find("tag=mouse"), "nobody"));
  await price("12.50");
  await compare.same("a search whose prices are numbers", 200, at(find("tag=mouse"), "nobody"));
  await everywhere(bench, "ALTER TABLE discovery_search_items RENAME TO discovery_search_items_away");
  await compare.same("a search without the index", 500, at(find("tag=mouse"), "nobody"));
  await everywhere(bench, "ALTER TABLE discovery_search_items_away RENAME TO discovery_search_items");
  const found = await compare.same("a search with the index", 200, at(find("tag=mouse"), "nobody"));
  const [item] = found.native.json<Found>().items;
  compare.note("a search with the index", item?.catalog_item_id === id("cit", searched.pikachu) ? null : "is another");
}
