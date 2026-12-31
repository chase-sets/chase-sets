---
slug: inventory-csv-import
title: "Import inventory from a CSV file"
description: Use the review-first inventory import to bring stock into Chase Sets from a native CSV, understand seller-SKU resolution and quantity modes, and turn accepted rows into draft listings.
audience: seller
category: selling
citedPolicies: []
relatedFlows: ["listing-confirmation"]
claimCategories: []
reviewedAt: "2026-12-29"
promiseTable:
  - claim: Inventory imports validate every row in a review-first batch, resolve rows by seller SKU or catalog identifier, and keep unknown or duplicate rows in review instead of guessing.
    issues: ["#4358"]
    tests:
      [
        "bounded-contexts/inventory/features/import-batches/domain/import-source-adapters.test.ts",
        "bounded-contexts/inventory/features/import-batches/api/runtime.test.ts",
      ]
  - claim: Committing an import can create inventory items and draft listings while preserving rejected rows for review, and publication stays a separate listing action.
    issues: ["#4358"]
    tests: ["bounded-contexts/inventory/features/import-batches/api/runtime.test.ts"]
  - claim: A quantity a seller types goes down with each unit sold on Chase Sets, ends the sale at zero, and comes back when an order is cancelled before it ships or a TCGplayer or eBay order is cancelled in full; added stock never raises it.
    issues: ["#14580", "#14590"]
    tests: ["bounded-contexts/marketplace/features/listings/tests/inventory-capacity-recovery.db.test.ts"]
---

## How importing works

Inventory imports are review-first. You upload a CSV, Chase Sets checks every row before anything changes, and you review the rows that passed and the ones with problems on the [Inventory imports](/account/inventory/imports) page. Nothing enters your inventory or goes live until you choose **Import ready rows**, so a bad row is never guessed into stock.

This guide covers the **native Chase Sets CSV**. You can also upload a TCGplayer, eBay, Shopify, Whatnot, or CardTrader CSV by choosing that source on the same page. The [seller migration guide](/help/selling/seller-migration-tcgplayer-ebay) covers TCGplayer and eBay files; the review and import steps below are the same.

## The template

From the [Inventory imports](/account/inventory/imports) page, **Download template** gives you a file that already has the required headers and one example row for each active storage location on your account. Archived locations are not included.

A native row uses these columns:

- `catalogItemId` — the Chase Sets catalog item, or leave it out when the row resolves by seller SKU.
- `storageLocationId` — the location's id, which the template and the inventory export fill in for you. You can use `storageLocation` with the visible name of an active storage location instead. A row with neither goes to the default storage location you choose at upload.
- `totalQuantity` — the stock count, interpreted by the quantity mode you choose at upload.
- Option columns such as `option:form` and `option:condition` — use catalog dimension ids or their visible labels, and option ids, codes, or visible labels for the values.
- `acquisitionCostAmount` and `acquisitionCostCurrencyCode` (three capital letters, such as `USD`) — what you paid, when you want to track cost. Include both or neither.
- `acquisitionOccurredAt` — when you got the stock, if you want to record it. Use a date and time with a timezone, such as `2026-12-01T15:00:00Z`.
- `sellerSku` — your own SKU for the row (see below).
- `listingPriceAmount`, `listingPriceCurrencyCode` (such as `USD`) and `listingQuantityCap` — include all three when you want the import to create a draft listing. The cap cannot be more than `totalQuantity`.
- `rowNote` — a free-text note for your own reference during review.

If a row has both a location id and a location name, the id wins. A row that names a location you don't have is not imported, even when you chose a default. The review says which name it was and what to use instead. Correct the name in your file and import that row again.

An example header and row:

- Header: `catalogItemId,storageLocation,totalQuantity,option:form,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote`
- Row: `cat_seed_charizard_base_set,Main shelf,2,Raw,Near Mint,75.00,USD,box-a-001,125.00,USD,1,Base Set restock`

## Seller SKUs and how rows resolve

If you already have a seller-SKU mapping, a native row can use `sellerSku` (or the header `Seller SKU`) with no `catalogItemId`. Seller SKUs are owned by Inventory and scoped to your account, so the same SKU text can safely map to different products for different sellers. Unknown or duplicate SKU mappings stay in import review rather than resolving to the wrong product. If a row also has a barcode in a `GTIN`, `UPC`, or `EAN` column, Chase Sets tries the barcode before the SKU.

A SKU-only row therefore looks like this:

- Header: `Seller SKU,storageLocation,totalQuantity,acquisitionCostAmount,acquisitionCostCurrencyCode,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote`
- Row: `box-a-001,Main shelf,2,75.00,USD,125.00,USD,1,Restock by account SKU`

Keep your SKU scheme stable if you plan to reprice or re-import by SKU later.

## Quantity modes

At upload you choose how `totalQuantity` is read:

- **Add stock** treats the number as a signed adjustment to existing stock. It cannot be zero.
- **Replace stock** treats the number as the exact count to sync to. Zero is allowed.

Choose **Replace stock** when the file represents your exact current stock — for example when you re-upload an edited current-inventory export. Choose **Add stock** only when the rows are deliberate stock adjustments. You can export your current inventory from the same [Inventory imports](/account/inventory/imports) page; that export already uses native headers and exact counts, so it round-trips cleanly with **Replace stock**.

With **Replace stock**, the file is compared with all the stock you have of an item at that storage location. If you add a row yourself, give each item only one row per location: rows that set the same stock to a different total are not imported, and the review names them. If you have several stock entries for the same item at one location, such as two graded cards, an unedited export leaves them as they are, and a file that says 0 sets them all to 0. When they are all at 0, one row with the new total restocks the item. For any other change, open each entry's stock page.

## Import and review the result

**Import ready rows** adds the rows that passed to your inventory. When a row includes a listing price, its currency and a quantity limit, the import can also create a **draft** listing next to the inventory item. Rows with problems stay on the review page so you can fix a catalog or option choice and import them after that; they are never imported silently.

Finish an import within 24 hours of uploading the file. After that it expires, and you upload the file again.

Publishing is always a separate step. Open [your listings](/account/listings) to inspect each draft before it goes live, and confirm it meets the [condition and photo standards](/help/selling/condition-and-photo-standards). Your locked sales fee is shown at that point; the live schedule is on [Marketplace sales and checkout fees](/sales-fees).

## How a listing's quantity works

If you leave a listing's quantity empty, it offers everything you have in stock, including stock you add later.

If you type a quantity, that is how many are for sale from then on:

- Each one sold uses one up, whether it sells on Chase Sets, TCGplayer or eBay. If you typed 5 and 2 sell, 3 are left.
- When the last one sells, the listing goes off sale, even if you have more in stock.
- If a Chase Sets order is cancelled before it ships, its units go back on sale.
- Adding stock never raises the number. To sell more, open the listing and set a new quantity.

A TCGplayer or eBay sale counts once Chase Sets has read the order. If the whole order is cancelled there, its units count toward the listing's quantity again, unless you have set a new quantity since. Chase Sets doesn't change your stock, so add the units back if you still have them. The listing never offers more than you have in stock.

## Import checklist

- Download the template or export your current inventory as the starting file.
- Use `sellerSku` for rows you want resolved by your own SKU, and keep that scheme stable.
- Choose **Replace stock** for an exact stock snapshot and **Add stock** only for deliberate adjustments.
- Review rows with problems and fix catalog or option choices before importing.
- Treat any listings the import creates as drafts until you inspect and publish them.
