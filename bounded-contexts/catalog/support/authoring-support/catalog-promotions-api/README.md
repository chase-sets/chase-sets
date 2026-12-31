# Catalog promotions API

The routes of the Catalog that decide what a promotion decides, for the
[native platform API](../../../../../deployables/platform-api/native/README.md). They are a crate and a
mount of their own, because they use the rules of
[the lane that promotes](../../../features/source-observations/api/bulk-review-jobs-runner/README.md),
which itself uses [the crate of the Catalog's other routes](../catalog-api/README.md).

The TypeScript routes stay, and answer until `PLATFORM_API_NATIVE_CONTEXTS` names `catalog-promotions`.
It can be named with or without `catalog`. Both write the same streams, so requests may be split between
them.

| Route | Handler |
| --- | --- |
| `POST /api/catalog/items/{id}/detach-promotion-target-references` | `detach.rs` |

It needs `catalog.manage`.

An operator takes references from an item, so that another item can have them. A reference may be one the
item has, one that imports count as the item's, or both. Whatever a promotion would look at to find the
item of a reference is read first, by the same search (`promotion/discovery.rs` and `postgres/targets.rs`
of the runner). `promotion/detach.rs` there decides, and everything it writes is stored at once: the
references the item no longer has, and one release on the stream of each reference that was counted. A
claim from before references had one spelling is on another stream, so it is repeated on the one where it
is released.

## Database access

The host reads `DATABASE_URL_CATALOG`, besides what every context needs. The login needs:

1. `SELECT, INSERT, UPDATE` on `event_store_streams`, `SELECT, INSERT` on `event_store_events`, and
   `USAGE` on `event_store_events_global_position_seq`.
2. `SELECT, UPDATE` on `catalog_provider_integration_profile_versions`. Nothing is written there. The lock
   that keeps those versions as they are until the change is stored needs the second right.

It uses the indexes and functions `catalog_promotion_*` on `event_store_events`, which the Catalog's schema
has, and refuses to search without them.

## What it refuses and what it keeps

1. The id is looked at first, then the list, then each reference in turn, all before anything is read. More
   than 50 references are 400. No reference is a change that writes nothing.
2. References that are spelled differently and mean the same count once. The answer has them in the one
   spelling that imports use, in the order they were sent.
3. Nothing is released where one of the references is counted as another item's, where an import has begun to
   write the item and has not finished, or where the item does not exist. Each is 400 with its own words, and
   the first reference that has such a reason decides which.
4. A reference that the item has cannot be taken from an item that is archived or removed. One that is only
   counted can.
5. An id that one provider gives to different cards counts as the item's that had it before.
6. A change that is overtaken by another one is 409 and writes nothing.
7. The answer's headers name every event that was stored, so that a later read can wait for them.
8. The streams it reads count toward the memory a request may use. One that needs more than there is goes to the
   TypeScript API whole, before anything is stored.

Two answers differ from the TypeScript API's, which is 500 to both: a reference whose provider or key is only
blanks, and one with the character NUL, are 400 `validation_failed` here.

## Proof

`deployables/platform-api/__tests__/native-catalog-promotions-parity.test.ts` sends the same requests to the
TypeScript API and to this host in front of a second one, on two copies of the same databases. It compares the
status, headers and body of each answer, then every event. It is run like the one for
[Collections](../../../../collections/features/saved-lists/api/collections-api/README.md#proof), on a cluster of
its own.
