---
slug: seller-migration-tcgplayer-ebay
title: "Seller migration from TCGplayer or eBay: a bulk-listing on-ramp"
description: Move an existing TCGplayer or eBay CSV into Chase Sets, review the result, create draft listings, and reprice them in bulk without overstating what beta supports.
audience: seller
category: selling
reviewedAt: "2026-12-25"
citedPolicies:
  ["commercial-terms.marketplace-sales-fee-schedule", "settlement.clearance-window", "settlement.payout-bounds"]
relatedFlows: ["listing-confirmation", "payout-setup"]
claimCategories: ["fees", "payouts"]
promiseTable:
  - claim: The TCGplayer importer recognizes TCGplayer SKU first and Product ID as a fallback, infers condition when it can, and keeps unresolved rows in review.
    issues: ["#4085"]
    tests:
      [
        "bounded-contexts/inventory/features/import-batches/domain/import-source-adapters.test.ts",
        "bounded-contexts/inventory/features/import-batches/api/runtime.test.ts",
      ]
  - claim: The first price or stock change reaches TCGplayer only after the browser extension has read which TCGplayer seller is signed in.
    issues: ["#12625"]
    tests: ["bounded-contexts/channels/features/connector-client/tests/staged-basis.test.ts"]
  - claim: The eBay importer accepts listing and variation identifiers, custom labels, catalog identifiers, quantities, and prices as mapping candidates without silently publishing rows.
    issues: ["#4085"]
    tests:
      [
        "bounded-contexts/inventory/features/import-batches/domain/import-source-adapters.test.ts",
        "bounded-contexts/inventory/features/import-batches/api/runtime.test.ts",
      ]
  - claim: Inventory import review can commit accepted rows into inventory and draft listings while preserving rejected rows for review; publication remains a separate listing action.
    issues: ["#4085"]
    tests: ["bounded-contexts/inventory/features/import-batches/api/runtime.test.ts"]
  - claim: Bulk repricing accepts seller SKU or listing ID rows, suppresses unchanged prices before Marketplace, records applied, unchanged, failed, and unconfirmed outcomes, and exports a results CSV.
    issues: ["#4085", "#4328"]
    tests:
      [
        "bounded-contexts/pricing/features/bulk-reprice-ingestion/tests/bulk-reprice-ingestion.db.test.ts",
        "bounded-contexts/pricing/features/bulk-reprice-ingestion/domain/csv.test.ts",
      ]
  - claim: Bulk repricing enforces one active job per account, supports cancellation, and applies the live upload-row ceiling rather than an unbounded batch.
    issues: ["#4328"]
    tests:
      [
        "bounded-contexts/pricing/features/bulk-reprice-ingestion/tests/bulk-reprice-ingestion.db.test.ts",
        "bounded-contexts/pricing/features/bulk-reprice-ingestion/domain/policy.test.ts",
      ]
  - claim: Payout requests stay blocked until payout setup and its destination are ready, and available sale proceeds still follow delivery and clearance rules.
    issues: ["#4085", "#4287"]
    tests:
      [
        "bounded-contexts/settlement/features/payout-readiness/ui/payout-setup-page.test.tsx",
        "bounded-contexts/settlement/features/payouts/api/runtime.test.ts",
        "bounded-contexts/settlement/features/wallets/read-model/queries.db.test.ts",
      ]
---

## The short version

Chase Sets has two separate bulk tools for a seller moving an existing catalog. Use the review-first inventory import to bring over stock and create draft listings. Use the bulk reprice on-ramp afterward when you want to change prices on listings that already exist. The reprice tool does not create listings.

This is a beta on-ramp, not a promise of a one-click marketplace migration or a provider sync. The CSV importer reads the file you upload; it does not store your TCGplayer or eBay credentials or schedule later provider syncs. Bulk reprice may not be available for your account yet.

## Before you upload

Keep a copy of the source export. Decide which active Chase Sets storage location should receive the rows. If your stock is in more than one place, add a `Storage Location` column with the exact name of a location for each row. The location you choose at upload is only for rows that leave it blank, and a row that names a location you don't have is not imported. A file from Shopify already has a `Location` column, and Chase Sets reads it the same way unless you add your own. For an export that represents the exact current stock, choose **Replace stock**; use **Add stock** only when the file contains intentional stock adjustments.

The seller-facing flow is [Inventory imports](/account/inventory/imports). You can upload from that page, choose where the file is from, review the rows that passed and the ones with problems, fix rows that need a catalog or option choice, and import the ready rows.

## Move TCGplayer inventory

1. Export your TCGplayer inventory as CSV and keep the provider's `TCGplayer SKU` or `Product ID` columns in the file. Include `Condition` and `Quantity`. To start draft listings too, include `TCG Marketplace Price` and a `Currency` column with a code such as `USD`.
2. Open [Inventory imports](/account/inventory/imports), choose **TCGplayer CSV**, choose **Replace stock** for an exact inventory export, select a storage location, and upload the file.
3. Review the rows. Chase Sets tries `TCGplayer SKU` first and falls back to `Product ID`. A `Product ID` row still needs an inferable condition or another option choice before it can pass. An unmapped reference stays in review instead of being guessed.
4. Choose **Import ready rows**. A row with stock, a price and its currency also gets a **draft** listing. A row without a price changes stock only. A row with stock and a price but no currency is not imported, and the review shows why. Publishing is a separate action in [your listings](/account/listings), so inspect the draft before it goes live.

The importer also carries a `Seller SKU` when present. When it is absent in a TCGplayer row, the source SKU is used as the account SKU candidate; keep your own SKU scheme stable if you plan to reprice by SKU later.

A price on a row with stock needs its currency. If your file has prices and no `Currency` column, add one with a code such as `USD`. A row without a price needs no currency. For a sold-out row with a quantity of 0, or a row that takes stock away, you can keep the price or leave it blank: either way the row only changes stock.

An unedited TCGplayer inventory and pricing export, with columns such as `TCGplayer Id`, `Total Quantity`, and `Add to Quantity`, is the exception. It is read for stock only, so it needs no currency and you can leave its prices as they are. Upload it with **Replace stock**. Its prices are not carried into draft listings, and custom listings that have no TCGplayer SKU are skipped.

## Connect TCGplayer with the browser extension

If you also connect TCGplayer in [Channels](/account/channels) and start syncing, your first price or stock change goes to TCGplayer only after the extension has read your TCGplayer orders or market prices once. That read tells us which TCGplayer seller is signed in, so your changes go to the right store.

Allow the extension to read your TCGplayer orders and market prices, stay signed in to TCGplayer, and keep that browser open. If you change a price before the first read, the change waits. The extension tries again by itself, which can take several minutes. You don't need to change the price again.

## Move eBay inventory

1. Export the eBay inventory or active-listing rows you want to migrate as CSV. Keep any identifiers your export provides: `Item ID`, `Variation ID`, `Custom label`, `ePID`, `GTIN`, `Quantity`, `Current price`, `Currency`, and `Condition`. A price needs its currency, such as `USD`; a row without a price brings in stock only.
2. In [Inventory imports](/account/inventory/imports), choose **eBay CSV**, choose **Replace stock** for an exact snapshot, choose a storage location, and upload the file.
3. Review the rows. The eBay profile tries listing and variation references, then seller SKU, catalog identifiers, and GTIN candidates. Condition is used for selected-option inference when available. Rows that do not match stay in review for correction.
4. Choose **Import ready rows**, then review any resulting drafts in [your listings](/account/listings). The import does not silently publish an eBay row as a Chase Sets listing.

Give each graded card its own row with a quantity of 1, because one certificate cannot cover two copies. With **Replace stock**, two new graded cards of the same item each get their own stock entry when both rows have a grader and a certificate number. With **Add stock**, every graded card gets its own stock entry when its row has a grader and a certificate number. If a card with that certificate number is already in your stock, its row is not imported, and the review names the certificate. Import the report without opening it in a spreadsheet first: some spreadsheets change long item or certificate numbers to a form like `1.23E+11`. Chase Sets refuses the whole file if it finds either problem and tells you which rows to fix. The price and currency rules are the same as for TCGplayer files.

## Rows that have sold out

With **Replace stock**, a row with quantity 0 sets that item's stock to 0 at the row's storage location, with or without a price. Stock at your other locations stays as it is. It never creates a draft listing. If you already have a listing for that stock, buyers can no longer buy it.

If an order or hold is using some of the stock, that row is not imported and the review shows why. The other rows still import.

## Items with more than one stock entry

You can have several stock entries for the same item at one location, such as two graded cards. **Replace stock** compares the file with all of them together. If the totals match, the stock stays as it is. If the file says 0, every entry is set to 0. If every entry is already at 0, one row with the new total restocks the item. If the totals differ in any other way, those rows are not imported, and you change each entry from its stock page.

If only one of several graded cards of the same item sold, the file can't tell us which entry that was. Change that card from its stock page.

## If some rows are not imported

Fix those rows, then upload a file with only those rows. If you upload the whole file again with **Add stock**, the rows that were already imported are counted twice, except graded cards that are in your stock with their certificate number. With either choice, rows with a price can start a second draft listing.

## Reprice listings in bulk

Once listings exist, open [Bulk reprice](/account/bulk-reprice). If the page says bulk reprice is not available for your account yet, change prices on your listings instead. Otherwise, download its template or use a CSV with these headers: `sellerSku`, `listingId`, and `newPrice`. Each row needs either `sellerSku` or `listingId`, plus a positive price.

The job resolves rows against your current listings first. A price that is already current becomes `unchanged` and is not sent to Marketplace. Other rows are applied in the durable job, with `applied`, `unchanged`, `failed`, or `unconfirmed` outcomes and a downloadable results CSV. For an `unconfirmed` row, we couldn't tell whether the price changed, so check the listing before you upload it again. Only one active bulk-reprice job is allowed for an account, and you can cancel a queued or running job from the status page.

The launch policy's default upload ceiling is 250,000 rows. That is a validation ceiling, not a throughput promise. No wall-time, rows-per-second, or interactive-latency number is published here until an operator records a staging run; see the [bulk-listing proof walkthrough](https://github.com/chase-sets/chase-sets/blob/main/bounded-contexts/public-presence/docs/seller-migration-bulk-listing-proof.md) for the pending evidence and the exact shipped commands.

## Compare fees and check current terms

Use the [TCGplayer comparison page](/compare/tcgplayer) and [eBay comparison page](/compare/ebay) for dated side-by-side context. The [comparison calculator](/compare/tcgplayer#fee-calculator) lets you enter the same item price before comparing. Chase Sets' live fee schedule remains the canonical source for the fee you lock when you confirm a listing: [Marketplace sales and checkout fees](/sales-fees).

If you receive beta access, read the [Founders offer terms](/founders) and confirm that your account's current admission status makes the offer available before pricing your first listings. This migration guide does not reproduce offer values or eligibility rules; the terms page and current account state are authoritative. The [campaign claims record](https://github.com/chase-sets/chase-sets/blob/main/docs/campaigns/offer-economics-claims-substantiation.md) is the public-copy truth gate while the offer is pre-launch.

## Set up payouts before your first sale

Open [payout setup](/account/payouts/setup) and complete the account and payout-destination details in the Chase Sets setup page. Check the readiness state before you expect a payout. Once setup is ready, [Payouts](/account/payouts) shows what is available and lets you request a payout within the published bounds.

Sale proceeds do not become immediately available just because a buyer paid. Delivery must be recorded and the applicable clearance window must pass; support, fraud, chargeback, negative-balance, or stale-setup conditions can hold a request. [Getting paid](/help/selling/getting-paid) is the detailed payout reference.

## Migration checklist

- Keep your source CSV and choose where the file is from.
- Use **Replace stock** for an exact inventory snapshot and **Add stock** only for deliberate adjustments.
- Review rows with problems and selected condition or other options before importing.
- Treat imported listings as drafts until you inspect and publish them.
- Use bulk reprice only for existing listings, and keep its results CSV.
- Compare the same item price on the comparison pages and calculator.
- Complete payout setup before relying on sale proceeds.
