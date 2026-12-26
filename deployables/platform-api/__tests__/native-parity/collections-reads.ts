import type { Bench } from "./collections-bench";
import { id, items, lists, options, type CallerName } from "./collections-fixtures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";

const nothing = { list: id("svl", 900), intent: id("sli", 900), operation: id("slo", 900) };
const operation = `/account/list-operations/${nothing.operation}`;
/** Every route, with what it answers a caller who may use it but asks for nothing that exists. */
const routes: readonly (readonly [method: "GET" | "POST", path: string, status: number])[] = [
  ["GET", "/saved-lists", 200],
  ["GET", `/saved-lists/${nothing.list}`, 404],
  ["GET", `/saved-lists/${nothing.list}/valuation`, 404],
  ["GET", "/account/lists/recent", 200],
  ["POST", "/account/list-additions", 400],
  ["GET", `/account/saved-list-intents/${nothing.intent}`, 400],
  ["POST", `/account/saved-list-intents/${nothing.intent}/claim`, 400],
  ["GET", "/account/list-operations", 503],
  ["POST", "/account/list-operations", 503],
  ["GET", operation, 503],
  ["POST", `${operation}/confirm`, 503],
  ["POST", `${operation}/begin-send`, 503],
  ["POST", `${operation}/apply`, 503],
  ["POST", "/account/list-operations/anonymous", 503],
  ["POST", "/guest/saved-list-intents", 400],
];

const refused = { forbidden: 403, nobody: 401 } as const;

/** Every kind of caller on every route. Recovery is not switched on yet. */
export async function callers({ compare, fixture, at }: Bench) {
  for (const [name, { standing }] of Object.entries(fixture.callers)) {
    const caller = name as CallerName;
    for (const [method, path, status] of routes)
      for (const verb of method === "GET" ? ["GET", "HEAD"] : ["POST"]) {
        const label = `${verb} ${path} by ${name}`;
        const ask = at(path, caller, { method: verb, ...(verb === "POST" ? { body: {} } : {}) });
        await compare.same(label, path.startsWith("/guest/") ? status : { ...refused, allowed: status }[standing], ask);
      }
  }
}

const pageOf = (answer: Readonly<{ json: <Body>() => Body }>) =>
  answer.json<Readonly<{ savedLists: Readonly<{ nextCursor: string | null; items: readonly unknown[] }> }>>()
    .savedLists;
const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Everything that can be asked for without changing it. */
export async function reads(bench: Bench) {
  const { compare, at } = bench;
  const summaries = (query: string, caller: CallerName = "owner") => at(`/saved-lists${query}`, caller);

  for (const query of [
    "",
    "?limit=5",
    "?limit=100",
    "?limit=1000",
    "?limit=1e1",
    "?limit=0x5",
    "?limit=%205%20",
    "?limit=5&limit=7",
    "?visibility=private",
    "?visibility=private,public",
    "?visibility=%20public%20,,unlisted",
    "?visibility=,",
    "?visibility=",
    "?visibility=public&visibility=private",
    "?lifecycle=all",
    "?lifecycle=archived",
    "?lifecycle=%20active%20",
    "?lifecycle=",
    "?lifecycle=all&visibility=unlisted&limit=2",
    "?cursor=",
    "?search=",
    "?search",
    "?unknown=1&=2&&",
  ])
    await compare.same(`saved lists ${query}`, 200, summaries(query));
  for (const query of [
    "?limit=",
    "?limit=0",
    "?limit=-1",
    "?limit=1.5",
    "?limit=five",
    "?limit=Infinity",
    "?limit=1_0",
    "?visibility=Public",
    "?visibility=private,none",
    "?lifecycle=gone",
    "?lifecycle=Active",
    "?cursor=nonsense",
    "?cursor=%22",
    `?cursor=${cursorOf(null)}`,
    `?cursor=${cursorOf([])}`,
    `?cursor=${cursorOf({ v: 1 })}`,
  ])
    await compare.same(`saved lists ${query}`, 400, summaries(query));

  for (const search of [
    "binder",
    "BINDER",
    "bind",
    "\u00e9toile",
    "\u00c9TOILE",
    "etoile",
    "100%",
    "%",
    "_",
    "keeping_here",
    "keeping here worth",
    "Dragon",
    "dragon r\u00fanir",
    "\u201cR\u00fanir\u201d",
    "Set of Card 2",
    "Near Mint",
    "nm",
    "Foil",
    "First Edition",
    options.matte,
    options.condition,
    items.configured,
    items.configured.toLowerCase(),
    items.configured.slice(4, 20),
    lists.binder,
    "  shelf  ",
    "shelf 1",
    "shelf & 1",
    "!shelf",
    "shelf:*",
    "shelf <-> 1",
    "'",
    '"',
    "\\",
    "\\%",
    "' OR 1=1 --",
    "\u{1f0a1}",
    "\u0130stanbul",
    "a".repeat(2_000),
  ])
    await compare.same(
      `search ${search.slice(0, 40)}`,
      200,
      summaries(`?lifecycle=all&search=${encodeURIComponent(search)}`),
    );
  for (const search of ["for+trade", "for%2Btrade", "%zz", "%E0%A4%A"])
    await compare.same(`search written ${search}`, 200, summaries(`?search=${search}`));

  await pages(bench);

  for (const listId of [lists.binder, lists.shared, lists.archived, lists.empty, id("svl", lists.filler)]) {
    await compare.same(`list ${listId}`, 200, at(`/saved-lists/${listId}`, "owner"));
    await compare.same(`list ${listId} with a query`, 200, at(`/saved-lists/${listId}?limit=0`, "viewer"));
    await compare.same(`valuation of ${listId}`, 200, at(`/saved-lists/${listId}/valuation`, "owner"));
  }
  // What a list shows others is no reason to answer them here.
  for (const listId of [lists.shared, lists.empty]) {
    await compare.same(`another account's list ${listId}`, 404, at(`/saved-lists/${listId}`, "stranger"));
    await compare.same(
      `valuation of another account's ${listId}`,
      404,
      at(`/saved-lists/${listId}/valuation`, "stranger"),
    );
  }
  for (const listId of [lists.stranger, nothing.list]) {
    await compare.same(`list ${listId}`, 404, at(`/saved-lists/${listId}`, "owner"));
    await compare.same(`valuation of ${listId}`, 404, at(`/saved-lists/${listId}/valuation`, "owner"));
  }
  for (const [listId, valued] of [
    ["binder", 400],
    [id("sll", 1), 400],
    [`${lists.binder}0`, 404],
    [lists.binder.toLowerCase(), 404],
    ["svl_", 404],
  ] as const) {
    await compare.same(`list ${listId}`, 404, at(`/saved-lists/${listId}`, "owner"));
    await compare.same(`valuation of ${listId}`, valued, at(`/saved-lists/${listId}/valuation`, "owner"));
  }
  for (const caller of ["owner", "viewer", "stranger", "recovery", "agent"] as const) {
    await compare.same(`lists of ${caller}`, 200, summaries("?lifecycle=all&limit=3", caller));
    await compare.same(`recent of ${caller}`, 200, at("/account/lists/recent?limit=1", caller));
  }
}

/** Follows the pages to their end, each with the cursor the other side gave. */
async function pages({ compare, at }: Bench) {
  const other = (side: Side): Side => (side === "native" ? "typescript" : "native");
  for (const query of ["lifecycle=all&limit=4", "limit=7&visibility=public,private", "search=shelf&limit=3"]) {
    let cursors: Readonly<Record<Side, string | null>> | null = null;
    let seen = 0;
    for (let page = 1; page <= 20; page += 1) {
      const from: Readonly<Record<Side, string | null>> | null = cursors;
      const answers = await compare.same(
        `page ${page} of ${query}`,
        200,
        (side): Ask => at(`/saved-lists?${query}${from ? `&cursor=${from[other(side)]}` : ""}`, "owner"),
      );
      if (answers.typescript.status !== 200 || answers.native.status !== 200) break;
      const found = { typescript: pageOf(answers.typescript), native: pageOf(answers.native) };
      if (sides.some((side) => (found[side].nextCursor === null) !== (found[other(side)].nextCursor === null))) break;
      seen += found.native.items.length;
      cursors = { typescript: found.typescript.nextCursor, native: found.native.nextCursor };
      if (cursors.native === null) break;
    }
    compare.note(`pages of ${query}`, cursors?.native === null && seen > 7 ? null : `stopped after ${seen} lists`);
  }

  const { native } = await compare.ask(at("/saved-lists?limit=2", "owner"));
  const cursor = pageOf(native).nextCursor!;
  const held = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Readonly<Record<string, unknown>>;
  await compare.same("another account's cursor", 200, at(`/saved-lists?limit=2&cursor=${cursor}`, "stranger"));
  await compare.same("a cursor of another query", 400, at(`/saved-lists?lifecycle=all&cursor=${cursor}`, "owner"));
  for (const change of [
    { v: 2 },
    { createdAt: "yesterday" },
    { createdAt: 1 },
    { createdAt: "0999-12-31T23:59:59.999Z" },
    { createdAt: "+010000-01-01T00:00:00.000Z" },
    { listId: "" },
    { snapshotPosition: "-1" },
    { snapshotPosition: 1 },
    { snapshotPosition: "+1" },
    { snapshotPosition: "00000000000000000001" },
    { snapshotPosition: "9223372036854775808" },
    { total: -1 },
    { total: 1.5 },
    { filterHash: "" },
  ])
    await compare.same(
      `a cursor with ${JSON.stringify(change)}`,
      400,
      at(`/saved-lists?cursor=${cursorOf({ ...held, ...change })}`, "owner"),
    );
  await compare.same(
    "a cursor from before every list",
    200,
    at(`/saved-lists?cursor=${cursorOf({ ...held, snapshotPosition: "0", total: 0 })}`, "owner"),
  );
}
