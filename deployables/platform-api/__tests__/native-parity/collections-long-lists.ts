import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { items } from "./collections-fixtures";

const long = [
  // Read twice: once to see how large it is, and once with room for all of it.
  { listId: id("svl", 701), lines: 300 },
  // More than the native host holds for one answer.
  { listId: id("svl", 702), lines: 2_500 },
];

/** A list is answered whole, however long it is and however many ask at once. */
export async function longLists({ compare, at, databases, native }: Bench) {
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
  const leftToTypeScript = () => native().log().split("platform-api.native.no-room").length - 1;
  const before = leftToTypeScript();
  for (const { listId, lines } of long) {
    const list = at(`/saved-lists/${listId}`, "owner");
    const { native: alone } = await compare.same(`a list of ${lines} lines`, 200, list);
    const together = await Promise.all(Array.from({ length: 48 }, () => compare.alone("one of many", "native", list)));
    const others = together.filter(({ status, text }) => status !== 200 || text !== alone.text).length;
    compare.note(`a list of ${lines} lines for many at once`, others === 0 ? null : `${others} had another answer`);
  }
  const left = leftToTypeScript() - before;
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