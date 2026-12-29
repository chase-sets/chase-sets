import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { addition, newList } from "./collections-additions";
import { items, plain } from "./collections-fixtures";

const long = [
  // Read twice: once to see how large it is, and once with room for all of it.
  { listId: id("svl", 701), lines: 300, relayed: false },
  // More than the native host holds for one answer.
  { listId: id("svl", 702), lines: 2_500, relayed: true },
];

/** How many requests the native host has found too large. */
const tooLarge = (bench: Bench) => bench.native().log().split("platform-api.native.no-room").length - 1;

/** A list is answered whole, however long it is and however many ask at once. */
export async function longLists(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const side of ["typescript", "native"] as const)
    for (const { listId, lines } of long) {
      const db = databases.on(side, "collections");
      await db.query(
        `INSERT INTO collections_saved_list_summaries
            (list_id, owner_account_id, title, visibility, lifecycle, line_count, tracked_unit_count,
              created_at, changed_at, created_global_position, last_global_position, last_stream_version)
          VALUES ($1, $2, 'A long list', 'private', 'active', $3::integer, $3::integer, '2026-12-01', '2026-12-01', 1, 1, 1)`,
        [listId, accounts.owner, lines],
      );
      await db.query(
        `INSERT INTO collections_saved_list_lines
            (line_id, list_id, catalog_item_id, product_id, selected_options, tracked_quantity, position,
              added_at, changed_at, last_stream_version)
          SELECT 'sll_long_' || $1 || '_' || n, $1, $2, $2 || '::' || n,
            '[{"dimensionId":"dim_condition","optionId":"opt_near_mint"},{"dimensionId":"dim_finish","optionId":"opt_foil"}]',
            1, n - 1, '2026-12-01', '2026-12-01', 1
          FROM generate_series(1, $3::integer) AS n`,
        [listId, items.configured, lines],
      );
    }
  const before = tooLarge(bench);
  for (const { listId, lines, relayed } of long) {
    const list = at(`/saved-lists/${listId}`, "owner");
    const { native: alone } = await compare.same(`a list of ${lines} lines`, 200, list, { relayed });
    const together = await Promise.all(Array.from({ length: 48 }, () => compare.alone("one of many", "native", list)));
    const others = together.filter(({ status, text }) => status !== 200 || text !== alone.text).length;
    compare.note(`a list of ${lines} lines for many at once`, others === 0 ? null : `${others} had another answer`);
  }
  const left = tooLarge(bench) - before;
  compare.note("only the longer list is left to the TypeScript API", left === 49 ? null : `${left} were`);
  // The other phases compare all that is stored, and these were never told by an event.
  for (const side of ["typescript", "native"] as const)
    for (const table of ["lines", "summaries"])
      await databases
        .on(side, "collections")
        .query(`DELETE FROM collections_saved_list_${table} WHERE list_id = ANY($1)`, [
          long.map(({ listId }) => listId),
        ]);
}
/**
 * An addition reads the whole history of its list. Where that is more than the native host may hold, the
 * TypeScript API makes the addition instead, once.
 */
export async function longHistories(bench: Bench) {
  const { compare, at, databases } = bench;
  const add = (body: unknown) => at("/account/list-additions", "owner", { method: "POST", body });
  const events = 9_000;
  const destination = newList(300, "A list with a long history");
  const { listId } = destination;
  const stream = `collections.saved-list-${listId}`;
  await compare.same("a list to be long", 200, add(addition({ destination })));
  for (const side of ["typescript", "native"] as const) {
    const db = databases.on(side, "collections");
    // Its one line is added again and again, each time as another line of another Product.
    await db.query(
      `INSERT INTO event_store_events
        SELECT (jsonb_populate_record(event, jsonb_build_object(
          'event_id', 'evt_' || lpad(n::text, 26, '0'),
          'stream_version', n,
          'global_position', nextval('event_store_events_global_position_seq'),
          'payload', jsonb_set(jsonb_set(jsonb_set(event.payload,
            '{lineId}', to_jsonb('sll_' || lpad(n::text, 26, '0'))),
            '{product,catalogItemId}', to_jsonb('cat_' || lpad((1000000 + n)::text, 26, '0'))),
            '{product,productId}', to_jsonb('cat_' || lpad((1000000 + n)::text, 26, '0') || '::'))
        ))).*
        FROM event_store_events event, generate_series(3, $2::integer) n
        WHERE event.stream_id = $1 AND event.stream_version = 2`,
      [stream, events],
    );
    await db.query("UPDATE event_store_streams SET current_version = $2 WHERE stream_id = $1", [stream, events]);
  }
  const before = tooLarge(bench);
  const existing = { kind: "existing", listId };
  const body = addition({ destination: existing, product: plain(11) });
  await compare.same("an addition to a long list", 200, add(body), { relayed: true });
  await compare.same("the same addition again", 200, add(body), { relayed: true });
  await compare.same("one that is refused", 400, add({ ...body, trackedQuantity: 3 }), { relayed: true });
  await compare.rows(
    "what the long list has of it",
    (side) => databases.on(side, "collections"),
    `SELECT jsonb_build_object('version', stream_version, 'type', event_type, 'payload', payload, 'metadata', metadata)::text AS row
      FROM event_store_events WHERE stream_id = '${stream}' AND stream_version > ${events} ORDER BY stream_version`,
  );
  const left = tooLarge(bench) - before;
  compare.note("each of them is left to the TypeScript API", left === 3 ? null : `${left} were`);
  // No other phase is to wait for the projections of so many.
  for (const side of ["typescript", "native"] as const)
    for (const table of ["events", "streams"])
      await databases.on(side, "collections").query(`DELETE FROM event_store_${table} WHERE stream_id = $1`, [stream]);
}
