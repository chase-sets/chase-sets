# Catalog item projection runner

The opt-in `native-postgres` feature runs one leased pass of
`catalog-item-projection` (source and target Catalog, subscription
`catalog.catalog-item-projection` version 1, revision 1, checkpoint
`catalog-item-projection:catalog:v1`, streams under `catalog.`), its leased
replay-only recovery and the operator's blocked-stream retry. Its settings are
checked against Catalog's worker-graph contract, `context.json` and the API's
handler set, and its statements against the incumbent's text. This crate has
no worker selection, grant, readiness, wake or serving change.

The shared runner owns the sessions, lease, transaction, application ledger
and quarantine. Each fact becomes the writes of the incumbent
`buildCatalogItemProjectionHandlers`, in its order, with the values
node-postgres would bind, sent as text: a string as itself, a number or
boolean through `String`, undefined and null as NULL. The handler set has no
realtime wrapper, so no outbox row is written.

- `created` upserts the item by its payload `itemId` as a draft (a second
  creation keeps the status); `metadata-revised` updates the same columns by
  the id in its stream (`catalog.item-<id>`).
- `blueprint-assigned`, `field-value-set` and `field-value-cleared`,
  `category-assigned` and `category-removed`, `tags-set`, `image-urls-set`,
  `product-asset-sets-set` and the image fallback set and clear update one
  column. A field value replaces every entry for its field with
  `JSON.stringify([{ fieldId, value }])` (undefined members left out); a
  category is appended once as `JSON.stringify([categoryId])` (undefined is
  `null`) and removed by text. Tags, image URLs and the fallback bind
  `JSON.stringify` (undefined binds NULL); asset sets bind `[]` unless an
  array.
- `published` makes the item active; `retired` and `archived` archive it;
  `draft-removed` deletes it, which cascades to its references and GTINs.
- The external product and catalog item reference links upsert by provider
  and external key (selected options `[]` unless an array), and the unlinks
  delete by them. Each is followed by a touch that raises the item's
  `updated_at` and `source_stream_version` to the fact's with `GREATEST`.
- `gtin-linked` upserts by GTIN with the stream's item; `gtin-unlinked`
  deletes by GTIN alone and reads no stream id.

Every other write binds the fact's recorded time and stream version. There is
no version guard, so the last applied fact wins on both sides.

Titles, subtitles and descriptions use the handlers' own
`coerceLocalizedTextMap`, not the localization contract's: a string becomes
`localizedTextMapFromEnglish` (its trimmed text under `en`), and any other
value is written as stored. A subtitle is NULL when falsy; a description
defaults to the empty string. The text beside each map is
`resolveLocalizedTextMap`: empty for a falsy value, else `values.en ??
values[defaultLocale] ?? values.en ?? ""`. The language code is
`normalizeLocaleCode(languageCode ?? "en")`. The rules are `src/text.rs`.

The incumbent's throws quarantine the stream on both sides: a stream outside
`catalog.item-` for every handler but created and the GTIN unlink, a language
code `normalizeLocaleCode` refuses or that is not a string, and a stored text
that is a number, `true` or a map whose `values` is missing or null. So do PostgreSQL's
rejections (a NULL id, title, tags or image URLs; a reference or GTIN for an
item never created). Each throw is checked before any bind this port stalls
on, as the incumbent throws before node-postgres binds.

The reset is the group's `replay-only`: a recovery or rebuild re-applies every
fact over the kept rows.

## Differences from the incumbent

The group stalls without writing, where the incumbent applies the fact, on:

1. a payload that is not an object (the incumbent's page read refuses it
   itself);
2. an array or object bound directly as text: an item, blueprint, field,
   category or GTIN id, a provider or external key, a product form, or a
   resolved text (an array as a PostgreSQL array literal, an object as its
   `JSON.stringify` in jsonb key order, which this port does not reproduce);
3. a language code outside ASCII (JavaScript's case mapping may turn it into
   a valid tag or not);
4. a stored text whose `values` is not an object, whose `defaultLocale` is an
   array or object, or whose `defaultLocale` names a property every object
   inherits (`constructor`, `toString` and the like) that the map does not
   hold itself.

The group needs a handback to pass them.

## Evidence and cutover

`catalog-item-native-runner-parity.db.test.ts` runs the example binary
against the incumbent on separate schemas of one disposable database over the
same stored facts. It compares the four tables, the ledger and quarantine,
and the checkpoint and recovery marker on both sides, and checks where the
native checkpoint stops. The scenarios cover an item's whole lifecycle,
string and stored texts, field values, categories, references and GTINs,
changes to an unknown item, a second creation, a removed draft, handback in
both directions, replay in place, operator rebuild, the throws and
PostgreSQL rejections with retries, and the stalls. Before wiring, census the
stored catalog item facts for the stalling shapes above: one such fact stalls
the group until a handback.

Product Measures waits on this group (its publisher reads the checkpoint,
ledger and blocked streams), and Catalog's read-after-write routes `/items/:id`
and `/items` wait on its checkpoint after a write, so those reads follow the
host's schedule and wakes once the group is native. Both seed paths (the
authoring seed and the representative catalog replay) drain it with Catalog's
handler sets under this group's lease, so a seed and the native runner never
apply it at once. Its checkpoint and recovery marker are compared too.

Catalog's admin catalog item projection builds its pages from the item's event
history without waiting on this group, and on `created` it also inserts a
draft `catalog_items` row if none exists (`ON CONFLICT DO NOTHING`), under its
own lease. This group's `created` upsert overwrites that placeholder, and the
placeholder never touches an existing row, so the two stay independent as they
are under TypeScript: wire them together, or this group first.
