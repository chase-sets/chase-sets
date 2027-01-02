# Inventory CSV Import Examples

Inventory imports use a review-first batch. Rows are validated before they create or adjust stock.

## Recovery And Privacy

An upload receives a durable validation job, not a synchronous stock change. Inventory stores only a versioned, hashed snapshot of recognized import fields in pages of at most 100 rows. It does not retain the uploaded file, its filename, unknown columns, or raw CSV. Do not put credentials, URLs, private paths, or secrets in import fields.

Keep the original file until review is complete. The pre-commit resume window is 24 hours from acceptance. Active validation or commit work is not expired. After the window, an inactive, uncommitted batch expires and its source is removed by exact snapshot identity. Original row diagnostics, the cleanup audit, and the first acceptance receipt remain available. Expired batches cannot commit; reselect the source for a new import.

After a lost response, return with the original account and acting User. The browser restores only an opaque attempt identity and reads its private result; it never restores or resends the file. An uncertain result disables another upload until the original result is confirmed or explicitly discarded after checking for accepted work. Signing in as another User or switching accounts does not authorize the saved attempt.

### Safe Snapshot Rollout

The schema ledger installs the additive snapshot tables and reader columns before new writers use them. The compatible reader converts retained CSV, parsed, or normalized-row work transactionally without revalidating its original admission. Once the safe-snapshot release is the rollback floor, one ledgered schema migration contracts the raw sources during schema bootstrap. Under the import cutover lock it converts any remaining legacy input and queued normalized-row work, re-sanitizes every retained raw row, job result and event snapshot, and then drops the raw-source columns, all in one transaction. History already in the safe shape is left as stored. A failure anywhere rolls the whole migration back with its ledger row, and the next bootstrap retries it; a lock timeout is retried by bootstrap. The ledger row makes the contraction run once per database: later bootstraps skip it and import-worker polls never contract. Repeated schema bootstrap never recreates retired columns.

New writers use the fenced `create-snapshot-v1` job and work-unit kind. New workers claim that kind plus legacy `create`, while base workers claim only `create` and `commit`; a base worker therefore ignores new work during a rolling update. Conversion moves queued legacy jobs and units to the fenced kind in the same transaction. Rollback to the floor release is safe: its own contraction returns early once the raw columns are gone, and its projections read a null source filename rather than the column. Rollback below the floor is unsupported, because base writers need the dropped columns. Import lists, details and Seller Desk attention items reference a batch by its id. No operator quiesce is required. A source that cannot be converted safely fails closed for audited same-identity reconciliation. The worker resumes the original job and immutable row outcomes, never a new batch identity.

### Connector Shadow Batches

A paired connector's TCGplayer Live export becomes a replace-mode import batch that only shows how the seller's listings match the Catalog; it is never applied. It uses its own `create-connector-shadow-v1` job kind, which releases before it never claim, and its stored batch status is `expired`, which those releases refuse to commit or fix. Current releases derive the status as usual, read the shadow marker instead, and refuse commits and row fixes for a marked batch, including inside each row's commit job. Ingests of one connection are serialized by a transaction-scoped lock, and only the newest export keeps a batch. A newer export ends the checks it replaces, queued or running, with the error `import_check_replaced_by_newer_export`; the periodic import cleanup ends any it missed. Superseded shadows are removed with their job and audited staged input once their validation finished, or five minutes after it was ended, on the next export or by the periodic import cleanup.

## Chase Sets CSV

Use this when the file already contains Chase Sets catalog identifiers and storage location names. Sellers can download a native template from the Inventory import page. The template includes the required native headers and one example row for each active storage location on that account. Archived storage locations are not included.

Sellers can also export current inventory from the Inventory import page. That export uses the same native import headers, includes the account's current `catalogItemId`, `storageLocationId`, selected option columns, `totalQuantity`, and acquisition cost when available, and can be edited and uploaded again without typing Chase Sets internal identifiers.

```csv
catalogItemId,storageLocation,totalQuantity,option:form,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote
cat_seed_charizard_base_set,Main shelf,2,Raw,Near Mint,75.00,USD,box-a-001,125.00,USD,1,Base Set restock
```

Use `storageLocation` for the visible active storage location name. `storageLocationId` is still accepted and is what the current-inventory export uses so reuploads target the exact same storage location.

A row's stock goes to the first of these that it has:

1. its own `storageLocationId`;
2. the location its name column says: `storageLocation`, `Storage Location`, `Storage Location Name`, `Location` or `Location Name`, in that order when a file has more than one;
3. the default location chosen for the upload.

The default is only for a row that says nothing. A row that names a location the account does not have is refused, not stocked at the default. This holds for every CSV source, with one exception: in an eBay file `Location` and `Location Name` are ignored, because eBay's `Location` is where an item ships from. Name the column `Storage Location` there. Shopify's inventory export has a `Location` column too, so its names must match the account's storage locations, unless a `Storage Location` column says otherwise. A row refused only for its location is corrected in the file; the review has no location choice for a row whose product is already known.

A location name must match exactly; only case and spaces around the name make no difference. A name with the same words and numbers but other spacing, punctuation or character forms, such as `back-room` for `Back Room`, is refused, and the message suggests the location it could mean. A name that more than one active location has is refused too.

An import counts what earlier imports wrote even when the stock list has not caught up yet, so importing the same Replace file twice in a row sets the same totals. The check before Import still reads the list. It can refuse a row that the import would have accepted, but it never changes stock. An item just added by hand counts once the stock list shows it.

Option columns may use Catalog dimension ids or visible dimension labels. Option values may use option ids, codes, or visible labels.

`acquisitionCostAmount` and `acquisitionCostCurrencyCode` are optional, but must be supplied together. The currency is the seller-authored uppercase three-letter acquisition denomination; imports do not infer or convert it.

If an account SKU mapping already exists, native rows may use `sellerSku` or `Seller SKU` without a `catalogItemId`. Seller SKU mappings are owned by Inventory and scoped to the importing account, so the same SKU text can safely map to different Products for different sellers. Unknown or duplicate mappings stay in import review.

```csv
Seller SKU,storageLocation,totalQuantity,acquisitionCostAmount,acquisitionCostCurrencyCode,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote
box-a-001,Main shelf,2,75.00,USD,125.00,USD,1,Restock by account SKU
```

## TCGplayer CSV

For a Live export, select **Replace stock**. Inventory uses `Total Quantity` as the balance, including zero. `Add to Quantity` is a pending change, not stock to apply. An additive import is refused. Low, market and marketplace (asking) prices are evidence only; a Live export never creates listing drafts or supplies a currency.

`TCGplayer Id` is the SKU. Only a separately supplied `Product ID` can identify the Catalog Item. An unmapped SKU without that separate reference stays in review, even if its number matches an unrelated product.

Other TCGplayer CSVs can use explicit SKU, quantity and listing columns:

```csv
TCGplayer SKU,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price,Currency,Seller SKU
tcg_sku_1,Charizard,Base Set,Near Mint,2,125.00,USD,box-a-001
tcg_sku_pikachu_jungle_nm,Pikachu,Jungle,Near Mint,5,8.50,USD,box-a-002
```

`TCGplayer SKU` maps to a Chase Sets product, including the selected options. `Product ID` maps only to the Catalog Item, so rows resolved by Product ID still need option values from the file or review before they can become inventory.

## Marketplace Files: Stock, Price And Drafts

These rules apply to TCGplayer, eBay, Shopify, Whatnot and CardTrader files, except a TCGplayer Live export, which only ever changes stock. A Chase Sets CSV asks for a draft with its own listing columns, so it keeps requiring `listingPriceAmount`, `listingPriceCurrencyCode` and `listingQuantityCap` together.

| Row | Result |
| --- | --- |
| Stock, a price and a currency | Changes stock and creates a draft listing. The file's quantity is the listing's quantity cap. |
| No price | Changes stock only. A currency on its own is ignored. |
| Quantity 0 with `replace`, with or without a price | Sets all stock of the item at the row's storage location to 0 and creates no draft. The price stays as source evidence. An item with no stock there is left as it is. |
| A negative quantity with `add`, with or without a price | Removes stock and creates no draft. The price stays as source evidence. |
| Stock and a price, but a missing or invalid currency | Rejected. The message names the currency; imports never guess one. |
| Stock and a price that is not an amount above 0, such as `N/A` | Rejected. A row that adds no stock ignores such a price. |

When two columns could hold the same value, the first one that is not empty is used. A price column whose header is not recognized counts as no price, so the review says how many rows have no price before the import starts.

A comma is read only as a thousands separator: `1,050.00` is accepted, and `10,50` is rejected instead of being read as 1050. A price has at most two decimals. Zeros after them are accepted, so `0.3500`, as TCGplayer writes it, is 0.35; `10.505` is rejected, because imports never round a price. The same holds for an acquisition cost. The largest price is 9,999,999,999.99.

```csv
Item number,Available quantity,Current price,Currency
123456789012,3,10.00,USD
123456789013,4,,
123456789014,0,10.00,USD
```

With `replace`, the first row creates a draft, the second changes stock only, and the third sets stock to 0.

## Quantity Modes

- `add` treats `totalQuantity` as a signed adjustment.
- `replace` treats `totalQuantity` as the exact stock count to sync to.

A seller can have several inventory items for one product at one storage location; every graded card is its own. A `replace` row, or the sum of the `replace` rows that name the same product and location, is compared with all of them together:

| Stock and file | Result |
| --- | --- |
| The totals match, as in an unedited export | Accepted. Stock stays as it is. |
| The file says 0 | Every item is set to 0, or none is when one of them is held. Rows that each name one graded card are rejected instead when the items hold more cards than that. |
| Every item is at 0, and every row is an eBay graded card with a grader and a certificate number | Each row creates an item of its own. |
| Every item is at 0, and one other row | The newest item that was not added with a certificate number is set to the row's quantity. If there is none, the row creates an item. |
| One item with stock, or none, and one row | The item is set to the row's quantity, or created. |
| No item, and every row is an eBay graded card with a grader and a certificate number | Each row creates an item of its own. |
| One item or none, and any other set of several rows | All rows are rejected, and the message names them and what to change. |
| Several items, and the totals differ | Rejected. Nothing in the file says which item to change, so change each one from its stock page. |

The item a row creates keeps the row's certificate number when the row's grader is the grading company of the item's options. A row that would bring in a card whose number is on another item in stock is rejected when it is imported: the message names the certificate, and nothing is added for that row. The other rows still import. A card that sold can come back as a new item.

A `replace` row is never matched to an item by certificate number. When one of several graded cards is sold, change that card from its stock page.

An `add` row for an eBay graded card with a grader and a certificate number creates an item of its own, unless that card is already in stock. Any other `add` row changes the oldest item, or creates one when there is none.

A row that would take stock below what active holds need, or below zero, is rejected when it is imported, and none of it is applied. The other rows still import.

After fixing rejected rows, upload only those rows. Uploading a whole `add` file again counts the rows that were already imported twice, except graded cards that kept their certificate number and are still in stock: those rows are rejected. `replace` counts nothing twice, but in either mode rows with a price can start another draft.

Current-inventory exports contain exact stock counts. Use `replace` when reuploading an edited export for repricing or restock sync; use `add` only when the rows are intentional stock adjustments.

Sync adapters should produce the same normalized row shape as CSV adapters and default to `replace`.
