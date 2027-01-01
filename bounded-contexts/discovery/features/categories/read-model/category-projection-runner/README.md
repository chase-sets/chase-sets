# Native Category Projection

Applies Catalog's category and item events to Discovery's category list (`discovery_categories`)
and to the two tables behind it. [The backend](../category-projection-backend/src/apply.rs) holds the
statements, this crate the runner. The rows are the same as
[the TypeScript projection's](../projection.ts); only the way to `item_count` differs.

## Item Counts

`item_count` is the number of active items in a category. An item assigned twice counts once.

- **An item's event moves the stored count.** Assigned, removed, published, retired and archived
  compare the item's row with the event, before that row is written, and add what changes: one, minus
  one or nothing. They do not read the category's other items. Everything else in the category's row is
  written again as before.
- **A category's event counts.** Created, revised, published, deprecated and archived count the
  category's active items; revised and the three changes of status also count those of its direct
  children. A category without a stored row is counted too.

The count, the item's row and the event's ledger entry are written in one transaction, and one group's
passes follow each other under its lease. So a page that fails, a replay over existing rows, and a rebuild
all start from a count that matches the rows.

A stored count that was wrong stays wrong by the same amount through item events. TypeScript counts again on
each of them. If a count is ever in doubt, compare it with the items:

```sql
SELECT c.category_id, c.item_count,
       (SELECT count(*) FROM discovery_category_catalog_items i
        WHERE i.status = 'active' AND i.category_ids @> jsonb_build_array(c.category_id)) AS counted
FROM discovery_categories c;
```

Rebuilding the group corrects it, and so does the next event of the category. Do not edit the row by hand.

## Tests

[The parity spec](../category-native-runner-parity.db.test.ts) applies the same events with both runtimes and
compares rows, ledger and checkpoints. Its case `g` covers the counts.
