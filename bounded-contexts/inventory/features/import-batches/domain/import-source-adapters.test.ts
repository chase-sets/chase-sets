import { describe, expect, it } from "vitest";
import {
  cardTraderCsvImportAdapter,
  ebayCsvImportAdapter,
  getInventoryImportSourceAdapter,
  nativeCsvImportAdapter,
  savedListImportAdapter,
  shopifyCsvImportAdapter,
  tcgplayerCsvImportAdapter,
  whatnotCsvImportAdapter,
} from "./import-source-adapters";

describe("inventory import source adapters", () => {
  it("keeps native rows canonical while applying a default storage location", () => {
    const rows = nativeCsvImportAdapter.normalize({
      csvText: "catalogItemId,totalQuantity,option:condition\ncat_1,2,near_mint",
      quantityMode: "add",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      rowNumber: 2,
      values: {
        catalogItemId: "cat_1",
        totalQuantity: "2",
        storageLocationId: "loc_1",
      },
      externalReference: null,
      selectedOptionCandidates: [{ dimensionKey: "condition", value: "near_mint" }],
    });
    expect(rows[0]?.rowFingerprint).toContain("condition:nearmint");
  });

  it("emits native seller SKU rows as account SKU reference candidates", () => {
    const rows = nativeCsvImportAdapter.normalize({
      csvText: "Seller SKU,storageLocationId,totalQuantity\nBox-A-001,loc_1,2",
      quantityMode: "add",
    });

    expect(rows[0]).toMatchObject({
      externalReference: {
        providerKey: "account",
        externalKey: "sku:box-a-001",
        targetIntent: "account-sku",
      },
      values: {
        sellerSku: "Box-A-001",
      },
    });
  });

  it("preserves immutable Saved List source evidence without applying a location default", () => {
    const rows = savedListImportAdapter.normalize({
      parsedRows: [
        {
          rowNumber: 1,
          values: {
            sourceListId: "svl_1",
            sourceListVersion: "4",
            sourceLineId: "sll_1",
            sourceRowId: "saved-list:svl_1:v4:sll_1",
            catalogItemId: "cat_1",
            productId: "product_1",
            totalQuantity: "2",
            "option:condition": "near_mint",
          },
        },
      ],
      quantityMode: "add",
      defaultStorageLocationId: "loc_ignored",
    });

    expect(rows[0]).toMatchObject({
      rowNumber: 1,
      values: {
        sourceListId: "svl_1",
        sourceListVersion: "4",
        sourceLineId: "sll_1",
        sourceRowId: "saved-list:svl_1:v4:sll_1",
        catalogItemId: "cat_1",
        productId: "product_1",
        totalQuantity: "2",
      },
      selectedOptionCandidates: [{ dimensionKey: "condition", value: "near_mint" }],
    });
    expect(rows[0]?.values).not.toHaveProperty("storageLocationId");
    expect(rows[0]?.values).not.toHaveProperty("acquisitionCostAmount");
  });

  it("normalizes TCGplayer seller portal rows to external references", () => {
    const rows = tcgplayerCsvImportAdapter.normalize({
      csvText: [
        "TCGplayer SKU,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price,Seller SKU",
        "tcg_sku_1,Charizard,Base Set,Near Mint,3,$12.50,box-1",
      ].join("\n"),
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      externalReference: {
        providerKey: "tcgplayer",
        externalKey: "sku:tcg_sku_1",
        displayName: "Charizard | Base Set | Near Mint",
      },
      externalReferences: [
        {
          providerKey: "tcgplayer",
          externalKey: "sku:tcg_sku_1",
          targetIntent: "product-reference",
        },
        {
          providerKey: "account",
          externalKey: "sku:box-1",
          targetIntent: "account-sku",
        },
      ],
      values: {
        storageLocationId: "loc_1",
        totalQuantity: "3",
        sellerSku: "box-1",
        listingPriceAmount: "12.50",
        listingQuantityCap: "3",
        sourcePriceAmount: "12.50",
      },
    });
  });

  it("keeps custom TCGplayer listings as explicit rejected-row evidence instead of aborting the import", () => {
    const rows = tcgplayerCsvImportAdapter.normalize({
      csvText: [
        "TCGplayer Id,Product Name,Set Name,Condition,Total Quantity,TCG Marketplace Price",
        "12345,Charizard,Base Set,Near Mint,3,12.50",
        "C-12345,Custom Bundle,Founder Lot,Near Mint,2,99.00",
      ].join("\n"),
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      rowNumber: 3,
      values: {
        importSkipReason: "Custom TCGplayer listings have no TCGplayer SKU to link.",
        tcgplayerCustomListingId: "C-12345",
        rowNote:
          "Not imported: custom TCGplayer listing C-12345 | Custom Bundle | Founder Lot has no TCGplayer SKU to link.",
        pendingQuantityDelta: "0",
      },
      externalReferences: [],
    });
  });

  it("normalizes app-style product id rows and signed add quantities", () => {
    const rows = tcgplayerCsvImportAdapter.normalize({
      csvText: "ProductId,Name,Qty,Price\n12345,Pikachu,-2,1.25",
      quantityMode: "add",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      externalReference: {
        providerKey: "tcgplayer",
        externalKey: "product:12345",
      },
      values: {
        totalQuantity: "-2",
        listingQuantityCap: "",
      },
    });
  });

  it("falls back to TCGplayer Id when an empty custom-listing column is present", () => {
    const rows = tcgplayerCsvImportAdapter.normalize({
      csvText:
        "TCGplayer Custom Listing Id,TCGplayer Id,Product Name,Set Name,Condition,Total Quantity,TCG Marketplace Price\n,C-12345,Pikachu,Jungle,Near Mint,2,1.25",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      values: {
        importSkipReason: "Custom TCGplayer listings have no TCGplayer SKU to link.",
        tcgplayerCustomListingId: "C-12345",
      },
      externalReferences: [],
    });
  });

  it("keeps TCGplayer product id as an ordered fallback when the row also has a SKU", () => {
    const rows = tcgplayerCsvImportAdapter.normalize({
      csvText:
        "TCGplayer SKU,Product ID,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price\nmissing_sku,12345,Pikachu,Jungle,Near Mint,2,1.25",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]?.externalReferences.map((reference) => reference.externalKey)).toEqual([
      "sku:missing_sku",
      "product:12345",
    ]);
  });

  it("normalizes eBay active listing exports into exact mapping candidates", () => {
    const rows = ebayCsvImportAdapter.normalize({
      csvText:
        "Item ID,Custom label,Title,Condition,Available quantity,Current price,ePID,UPC\n1001,box-1,Charizard,Near Mint,2,$12.50,epid-1,012345678905",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      externalReferences: [
        { providerKey: "ebay", externalKey: "listing:1001" },
        { providerKey: "ebay", externalKey: "sku:box-1" },
        { providerKey: "ebay", externalKey: "epid:epid-1" },
        { providerKey: "gtin", externalKey: "012345678905" },
      ],
      values: {
        totalQuantity: "2",
        sellerSku: "box-1",
        listingPriceAmount: "12.50",
      },
    });
  });

  it("normalizes Shopify product exports into variant, SKU, barcode, and handle candidates", () => {
    const rows = shopifyCsvImportAdapter.normalize({
      csvText:
        "Handle,Title,Variant ID,Variant SKU,Variant Barcode,Variant Inventory Qty,Variant Price\nbase-charizard,Charizard,987,box-1,012345678905,3,15.00",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      externalReferences: [
        { providerKey: "shopify", externalKey: "variant:987" },
        { providerKey: "shopify", externalKey: "sku:box-1" },
        { providerKey: "gtin", externalKey: "012345678905" },
        { providerKey: "shopify", externalKey: "handle:base-charizard" },
      ],
      values: {
        totalQuantity: "3",
        listingQuantityCap: "3",
      },
    });
  });

  it("normalizes parsed provider rows through the same source profile semantics", () => {
    const rows = shopifyCsvImportAdapter.normalize({
      parsedRows: [
        {
          rowNumber: 1,
          values: {
            Title: "Charizard",
            "Variant ID": "987",
            "Variant Inventory Qty": "3",
            "Variant Price": "15.00",
          },
        },
      ],
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]).toMatchObject({
      rowNumber: 1,
      externalReference: {
        providerKey: "shopify",
        externalKey: "variant:987",
      },
      values: {
        title: "Charizard",
        totalQuantity: "3",
        listingPriceAmount: "15.00",
        listingQuantityCap: "3",
      },
    });
  });

  it("normalizes Whatnot exports into listing and product candidates", () => {
    const rows = whatnotCsvImportAdapter.normalize({
      csvText: "Product ID,Listing ID,SKU,Title,Condition,Quantity,Price\nprod_1,lst_1,box-1,Charizard,Near Mint,1,20",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]?.externalReferences.map((reference) => `${reference.providerKey}:${reference.externalKey}`)).toEqual(
      ["whatnot:product:prod_1", "whatnot:listing:lst_1", "whatnot:sku:box-1"],
    );
  });

  it("normalizes CardTrader exports and reuses cross-provider TCGplayer/Cardmarket ids", () => {
    const rows = cardTraderCsvImportAdapter.normalize({
      csvText:
        "Product ID,Blueprint ID,TCGplayer ID,Cardmarket ID,Name,Expansion,Condition,Quantity,Price\nct_prod_1,ct_bp_1,12345,67890,Charizard,Base Set,Near Mint,4,11.25",
      quantityMode: "replace",
      defaultStorageLocationId: "loc_1",
    });

    expect(rows[0]?.externalReferences.map((reference) => `${reference.providerKey}:${reference.externalKey}`)).toEqual(
      [
        "cardtrader:product:ct_prod_1",
        "cardtrader:blueprint:ct_bp_1",
        "tcgplayer:product:12345",
        "cardmarket:product:67890",
      ],
    );
  });

  it("reads the first price column that holds a value", () => {
    const [ebay] = ebayCsvImportAdapter.normalize({
      csvText: "Item number,Available quantity,Start price,Current price\n1001,2,,10.00",
      quantityMode: "replace",
    });
    const [tcgplayer] = tcgplayerCsvImportAdapter.normalize({
      csvText: "TCGplayer SKU,Quantity,TCG Marketplace Price,My Price\n1001,2, ,12.50",
      quantityMode: "replace",
    });
    expect(ebay?.values).toMatchObject({ listingPriceAmount: "10.00", sourcePriceAmount: "10.00" });
    expect(tcgplayer?.values).toMatchObject({ listingPriceAmount: "12.50", sourcePriceAmount: "12.50" });
  });

  it.each([
    { price: "$1,050.00", quantity: "1,200", read: ["1050.00", "1200"] },
    { price: "10,50", quantity: "10,5", read: ["10,50", "10,5"] },
    { price: "1.050,00", quantity: "1,20,000", read: ["1.050,00", "1,20,000"] },
  ])("takes a comma out of $price only as a thousands separator", ({ price, quantity, read }) => {
    const [row] = ebayCsvImportAdapter.normalize({
      parsedRows: [
        { rowNumber: 2, values: { "Item number": "1001", "Available quantity": quantity, "Current price": price } },
      ],
      quantityMode: "replace",
    });
    expect([row?.values.listingPriceAmount, row?.values.totalQuantity]).toEqual(read);
  });

  describe("a row's storage location", () => {
    const place = (sourceKey: string, values: Readonly<Record<string, string>>) => {
      const [row] = getInventoryImportSourceAdapter(sourceKey).normalize({
        parsedRows: [{ rowNumber: 2, values }],
        quantityMode: "replace",
        defaultStorageLocationId: "loc_default",
      });
      return [row?.values.storageLocationId, row?.values.storageLocation];
    };
    const csvSources = ["native-csv", "tcgplayer-csv", "ebay-csv", "shopify-csv", "whatnot-csv", "cardtrader-csv"];

    it.each(csvSources)("uses the upload's default in %s only when the row names no location", (sourceKey) => {
      expect(place(sourceKey, { Quantity: "1" })).toEqual(["loc_default", undefined]);
      expect(place(sourceKey, { "Storage Location": " " })[0]).toBe("loc_default");
      expect(place(sourceKey, { storageLocation: " " })[0]).toBe("loc_default");
      expect(place(sourceKey, { "Storage Location": "Back Room" })).toEqual(["", "Back Room"]);
      expect(place(sourceKey, { "Storage Location ID": "loc_own", "Storage Location": "Back Room" })).toEqual([
        "loc_own",
        "Back Room",
      ]);
    });

    it("reads a plain Location column, except eBay's, which is where an item ships from", () => {
      for (const sourceKey of csvSources.filter((key) => key !== "ebay-csv")) {
        expect(place(sourceKey, { Location: "Back Room" })).toEqual(["", "Back Room"]);
      }
      expect(place("ebay-csv", { Location: "Austin, Texas" })).toEqual(["loc_default", undefined]);
    });

    it("prefers the seller's Storage Location column to the marketplace's own Location, whichever comes first", () => {
      expect(place("shopify-csv", { Location: "123 Main St", "Storage Location": "Back Room" })).toEqual([
        "",
        "Back Room",
      ]);
      expect(place("shopify-csv", { Location: "123 Main St", "Storage Location": "" })).toEqual(["", "123 Main St"]);
      expect(place("shopify-csv", { "Storage Location": "Back Room", storageLocation: "Front" })[1]).toBe("Back Room");
    });

    it.each([
      ["a card", "8001"],
      ["a custom listing", "C-8001"],
    ])("keeps it for %s in a TCGplayer Live export", (_name, tcgplayerId) => {
      const live = { "TCGplayer Id": tcgplayerId, "Total Quantity": "1", "Add to Quantity": "0" };
      expect(place("tcgplayer-csv", live)).toEqual(["loc_default", undefined]);
      expect(place("tcgplayer-csv", { ...live, Location: "Back Room" })).toEqual(["", "Back Room"]);
      expect(place("tcgplayer-csv", { ...live, Location: "Back Room", storageLocationId: "loc_own" })).toEqual([
        "loc_own",
        "Back Room",
      ]);
    });
  });

  it("rejects unsupported source keys at the registry boundary", () => {
    expect(() => getInventoryImportSourceAdapter("unknown")).toThrow("Unsupported inventory import source");
  });
});
