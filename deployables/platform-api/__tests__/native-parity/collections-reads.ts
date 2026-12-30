import { everyCaller, type Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { items, lists, options } from "./collections-fixtures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";

const nothing = { list: id("svl", 900), intent: id("sli", 900), operation: id("slo", 900) };
const operation = `/account/list-operations/${nothing.operation}`;
/** Each route is asked for nothing that exists. Recovery is not switched on yet. */
export const callers = (bench: Bench) =>
  everyCaller(bench, "accounts.view", [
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
    ["POST", "/guest/saved-list-intents", 400, { needs: "nothing" }],
  ]);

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
  await linePages(bench);

  for (const listId of [lists.binder, lists.shared, lists.archived, lists.empty, id("svl", lists.filler)]) {
    await compare.same(`list ${listId}`, 200, at(`/saved-lists/${listId}`, "owner"));
    await compare.same(`list ${listId} with a query`, 200, at(`/saved-lists/${listId}?limit=1000&x=1`, "viewer"));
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

type Detail = Readonly<{
  savedList: Readonly<{
    cover: Readonly<{ lineId: string }> | null;
    lines: readonly Readonly<{ lineId: string; position: number }>[];
    nextCursor: string | null;
  }>;
}>;

/** A list's lines, page after page, each with the cursor the other side gave. */
async function linePages({ compare, at, databases }: Bench) {
  const listed = (listId: string, query = "") => at(`/saved-lists/${listId}${query}`, "owner");
  const detail = (answer: Readonly<{ json: <Body>() => Body }>) => answer.json<Detail>().savedList;
  const binder = detail((await compare.ask(listed(lists.binder))).native);
  const count = binder.lines.length;
  compare.note("the lines of the binder", count > 4 && binder.cover ? null : `it has ${count}`);
  // The cover is its last line, so most pages show one of another page.
  for (const limit of [1, 2, count - 1, count]) {
    let from: string | null = null;
    let seen = 0;
    for (let page = 1; page <= count; page += 1) {
      const query = `?limit=${limit}${from ? `&cursor=${from}` : ""}`;
      const { native, typescript } = await compare.same(`lines ${page} by ${limit}`, 200, listed(lists.binder, query));
      if (native.status !== 200 || typescript.status !== 200) break;
      const [shown, theirs] = [detail(native), detail(typescript)];
      compare.note(`cursor ${page} by ${limit}`, shown.nextCursor === theirs.nextCursor ? null : "the texts differ");
      seen += shown.lines.length;
      from = shown.nextCursor;
      if (from === null) break;
    }
    compare.note(`lines by ${limit}`, from === null && seen === count ? null : `stopped after ${seen} of ${count}`);
  }
  const { native } = await compare.ask(listed(lists.binder, "?limit=2"));
  const cursor = detail(native).nextCursor!;
  const held = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Readonly<Record<string, unknown>>;
  for (const [name, status, listId, query] of [
    ["no limit", 400, lists.binder, "?limit="],
    ["a limit of nothing", 400, lists.binder, "?limit=0"],
    ["a limit that is no whole number", 400, lists.binder, "?limit=1.5"],
    ["a wrong limit of no list", 400, nothing.list, "?limit=x"],
    ["a wrong limit and cursor", 400, lists.binder, "?limit=0&cursor=x"],
    ["an empty cursor", 200, lists.binder, "?limit=2&cursor="],
    ["a cursor of another list", 400, lists.shared, `?cursor=${cursor}`],
    ["a cursor of no list", 404, nothing.list, `?cursor=${cursorOf({ ...held, listId: nothing.list })}`],
    ["a cursor of the lists", 400, lists.binder, `?cursor=${cursorOf({ v: 1, listId: lists.binder })}`],
    ["a cursor that is no text", 400, lists.binder, "?cursor=%22"],
    ["a cursor past the last line", 200, lists.binder, `?cursor=${cursorOf({ ...held, position: 2_147_483_647 })}`],
    ["a cursor of an empty list", 409, lists.empty, `?cursor=${cursorOf({ ...held, listId: lists.empty })}`],
  ] as const)
    await compare.same(`lines by ${name}`, status, listed(listId, query));
  await compare.same("another account's page", 404, at(`/saved-lists/${lists.binder}?cursor=${cursor}`, "stranger"));
  for (const change of [
    { v: 2 },
    { listId: null },
    { version: 0 },
    { version: "1" },
    { version: 2_147_483_648 },
    { position: -1 },
    { position: 0.5 },
    { position: 2_147_483_648 },
  ])
    await compare.same(
      `lines by a cursor with ${JSON.stringify(change)}`,
      400,
      listed(lists.binder, `?cursor=${cursorOf({ ...held, ...change })}`),
    );

  const both = (sql: string, values: readonly unknown[]) =>
    Promise.all(sides.map((side) => databases.on(side, "collections").query(sql, [...values])));
  const changed = `UPDATE collections_saved_list_summaries SET last_stream_version = last_stream_version + $2 WHERE list_id = $1`;
  await both(changed, [lists.binder, 1]);
  await compare.same("lines of a list that changed", 409, listed(lists.binder, `?limit=2&cursor=${cursor}`));
  await compare.same("lines of a changed list from the start", 200, listed(lists.binder, "?limit=2"));
  await both(changed, [lists.binder, -1]);

  // More lines than one page may have.
  await both(
    `INSERT INTO collections_saved_list_lines
     SELECT made.* FROM (SELECT * FROM collections_saved_list_lines WHERE list_id = $1 ORDER BY position LIMIT 1) line,
       generate_series(0, 100) n, LATERAL jsonb_populate_record(line::collections_saved_list_lines, jsonb_build_object(
         'line_id', 'many-' || n, 'list_id', $2::text, 'product_id', 'many-' || n, 'position', n)) made`,
    [lists.binder, lists.empty],
  );
  for (const query of ["", "?limit=100", "?limit=101", "?limit=99"]) {
    const { native } = await compare.same(`many lines${query}`, 200, listed(lists.empty, query));
    const { lines, nextCursor } = detail(native);
    const right = query === "?limit=99" ? 99 : 100;
    compare.note(`many lines${query} shown`, lines.length === right && nextCursor ? null : `it has ${lines.length}`);
    await compare.same(`many lines${query}, the rest`, 200, listed(lists.empty, `?cursor=${nextCursor}`));
  }
  await both("DELETE FROM collections_saved_list_lines WHERE list_id = $1", [lists.empty]);
}
