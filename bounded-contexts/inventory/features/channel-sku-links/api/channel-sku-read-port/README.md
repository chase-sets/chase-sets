# Inventory channel SKU read port

What Channels' live export job tells and asks Inventory about a seller's channel
SKUs. It is a library: the job calls it in a pass of its own, on the shared runner's
`Steps`. It has no lease, checkpoint, schedule or entry point.

- `postgres::note` is `noteListedSkus`. It opens a link for each SKU an export lists
  that is new, or that the export says something else of, 5,000 at a time. Each part
  locks the SKUs' fences first, in SKU order, so it waits for a stock commit of the
  same SKUs and such a commit waits for it. An export older than one already noted
  opens nothing. A SKU in stock is due a hundred years before a sold-out one, so the
  claims, which take the one due first, read it first. One that waits unread from an
  earlier export moves ahead too, unless it was tried eight times or its retry or
  claim has not run out. Then it opens the SKUs again that were held out for their
  printing and that Catalog can place now: the product names another Item for them,
  or the Item's Card Variant proves the printing. Then, in one more transaction, it
  opens those again whose printing the seller was asked about and whose card settles
  it by now, because it was printed in one edition only. One that is ignored, or
  that the seller answered anything about, stays as it is, and so does one whose card
  holds another printing of the seller's. At the very end it takes back the questions
  whether a SKU is raw or a slab, where the seller said that all their listings are raw,
  except of a SKU that they marked as a slab or set aside. What else they answered about
  it stays. The caller says how far into its pass another part may begin, and notes an
  export again that has more.
- `postgres::decided` is `readDecidedChannelSkuProducts`: which product each settled
  SKU is, or that the seller ignored it, and what TCGplayer calls its printing and its
  language where that is known. Channels' API also asks it which cards a seller has in stock.

## Grants

The parity spec of the job that calls it grants exactly these, on Inventory:

- SELECT, INSERT and UPDATE on `inventory_channel_sku_links`,
  `inventory_channel_sku_fences` and `inventory_channel_sku_listing_marks`.
- SELECT and UPDATE on `inventory_channel_sku_form_assertions`, which it locks and never changes.
- SELECT on `inventory_catalog_items` and
  `inventory_catalog_external_catalog_item_references`.

## Differences from the incumbent

- The SKUs held out for their printing, those asked about it and those asked about their form are
  each read and opened again in one transaction. The incumbent reads them outside one.
- The caller names each SKU once. The incumbent takes one that is named twice with the
  same evidence; Channels never sends it that.

## Evidence

The unit tests compare the digests with the incumbent's for the same text, and pin its
statements, its names for the printings and the functions that are translated here. Against a
database it is proven through its caller, by
`live-export-snapshots-native-runner-parity.db.test.ts` in Channels.
