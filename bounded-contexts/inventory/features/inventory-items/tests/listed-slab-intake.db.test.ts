import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { inventoryDraftListingMessageSchema } from "@chase-sets/inventory-draft-listing";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { ImportRowStockRefused } from "../../import-batches/domain/stock-refusals";
import type { ListedSlab } from "../api/listed-slab-intake";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { recordHeldCertificates } from "../read-model/certified-slabs";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for listed slab DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_slabs" as never;
const context: EventStoreContext = {
  tenantId: "tnt_slabs" as never,
  audit: { performedByUserId: "usr_slabs" as never, forAccountId: accountId },
};
const address = {
  name: "Card Shop",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const dimension = (id: string, name: string, options: readonly string[], form?: string) => ({
  dimensionId: id,
  dimensionName: name,
  required: true,
  appliesWhen: form ? [{ dimensionId: "form", optionIds: [form] }] : [],
  allowedOptions: options.map((label) => ({ optionId: label.toLowerCase(), code: label.toLowerCase(), label })),
});
const dimensions = [
  dimension("form", "Form", ["Raw", "Graded"]),
  dimension("company", "Grading Company", ["PSA", "CGC"], "graded"),
  dimension("grade", "Grade", ["9", "10"], "graded"),
];
const schema: InventoryProductSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};
const options = (company: string, grade: string) => [
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: company },
  { dimensionId: "grade", optionId: grade },
];
const slab = (change: Partial<ListedSlab> = {}): ListedSlab => ({
  accountId,
  source: "ebay:sandbox:110000000001",
  catalogItemId: "cat_card",
  selectedOptions: options("psa", "10"),
  certificationNumber: "12345678",
  storageLocationId: "loc_shelf",
  priceUsd: "125.5",
  confirmedAt: new Date(),
  ...change,
});

describeDb("adding a slab a seller already sells elsewhere", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "listed_slabs");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    services = inventoryModule.createServices(pools.inventory, {});
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf','acc_slabs','Shelf','S1',$1,false),('loc_old','acc_slabs','Old shelf','S2',$1,true),
         ('loc_bare','acc_slabs','No address','S3','{}',false),('loc_other','acc_other','Shelf','S1',$1,false)`,
      [JSON.stringify(address)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema)
       VALUES ('cat_card','Dragonite','active',$1),('cat_draft','Dragonite','draft',$1),('cat_box','Booster box','active',NULL)`,
      [JSON.stringify(schema)],
    );
  });

  const events = async () =>
    (
      await pools.inventory.query<{ stream_id: string; event_type: string; payload: Record<string, unknown> }>(
        "SELECT stream_id,event_type,payload FROM event_store_events ORDER BY global_position",
      )
    ).rows;
  const drafts = async () =>
    (
      await pools.inventory.query<{ message: unknown }>(
        "SELECT message FROM inventory_import_draft_listing_outbox ORDER BY message_id",
      )
    ).rows.map(({ message }) => inventoryDraftListingMessageSchema.parse(message));
  const held = (id: string, company: string, number: string, quantity: number, account = "acc_slabs") =>
    pools.inventory.query(
      `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,
         total_quantity,graded_card,updated_at) VALUES ($1,$2,'cat_card','p','[]','loc_shelf',$3,$4,now())`,
      [id, account, quantity, JSON.stringify({ gradingCompany: company, grade: "10", certificationNumber: number })],
    );

  it("adds one item with its certificate and one draft listing at its price, however often it is asked", async () => {
    const added = await services.listedSlabs.addListedSlab(slab(), context);
    expect(added).toMatchObject({ outcome: "added" });
    // The same listing again, even with another card, is the item it already became.
    expect(await services.listedSlabs.addListedSlab(slab(), context)).toEqual(added);
    expect(await services.listedSlabs.addListedSlab(slab({ selectedOptions: options("psa", "9") }), context)).toEqual(
      added,
    );
    const [created, ...rest] = await events();
    expect(rest).toEqual([]);
    const { itemId, listingId } = added as Extract<typeof added, { outcome: "added" }>;
    expect(created).toMatchObject({
      stream_id: "inventory.item-" + itemId,
      event_type: "inventory.item.created",
      payload: {
        totalQuantity: 1,
        storageLocationId: "loc_shelf",
        gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: "12345678" },
        acquisitionCostAmount: null,
      },
    });
    const [draft, ...others] = await drafts();
    expect(others).toEqual([]);
    expect(draft!.snapshot).toMatchObject({
      inventoryItemId: itemId,
      priceAmount: "125.50",
      priceCurrencyCode: "USD",
      quantityCap: 1,
    });
    expect(draft!.messageId.replace("imr_", "lst_")).toBe(listingId);
  });

  it("says an item with none in stock is sold out, unless this confirmation is what added it", async () => {
    const confirmed = slab({ confirmedAt: new Date(Date.now() - 60_000) });
    const added = await services.listedSlabs.addListedSlab(confirmed, context);
    const { itemId } = added as Extract<typeof added, { outcome: "added" }>;
    const change = (quantityDelta: number) =>
      services.items.adjustItem(
        { accountId, itemId, quantityDelta, reason: "Counted again" },
        withInventoryMutationAttempt(context, randomUUID()),
      );
    await change(-1);
    const before = await events();
    // The answer to this confirmation was lost, and its card sold before the seller went on.
    expect(await services.listedSlabs.addListedSlab(confirmed, context)).toEqual(added);
    // The same listing confirmed again later, when nothing remembers the first time.
    const again = slab({ confirmedAt: new Date(Date.now() + 60_000) });
    expect(await services.listedSlabs.addListedSlab(again, context)).toEqual({
      outcome: "refused",
      reason: "sold-out",
      itemId,
    });
    expect(await events()).toEqual(before);
    expect(await drafts()).toHaveLength(1);
    await change(1);
    expect(await services.listedSlabs.addListedSlab(again, context)).toEqual(added);
  });

  it("adds a certificate once when two requests ask at the same moment", async () => {
    const answers = await Promise.all([1, 2, 3].map(() => services.listedSlabs.addListedSlab(slab(), context)));
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(await events()).toHaveLength(1);
    expect(await drafts()).toHaveLength(1);
  });

  it("refuses a second listing with the certificate of an item added from another, once that item can be read", async () => {
    await services.listedSlabs.addListedSlab(slab(), context);
    const [created] = await events();
    await buildInventoryItemProjectionHandlers(pools.inventory)["inventory.item.created"]!({
      data: created!.payload,
      streamVersion: 1,
      timing: { recordedAt: "2026-12-28T00:00:00Z" },
    } as never);
    expect(await services.listedSlabs.addListedSlab(slab({ source: "ebay:sandbox:110000000002" }), context)).toEqual({
      outcome: "refused",
      reason: "certificate",
    });
    expect(await events()).toHaveLength(1);
    expect(await drafts()).toHaveLength(1);
  });

  it("refuses a certificate an item in stock has, and not a sold-out one's, another company's or another seller's", async () => {
    await held("inv_here", "PSA", "#1234 5678", 1);
    await held("inv_sold", "PSA", "999", 0);
    expect(await services.listedSlabs.addListedSlab(slab(), context)).toEqual({
      outcome: "refused",
      reason: "certificate",
    });
    expect(await events()).toEqual([]);
    expect(await services.listedSlabs.readKnownSlabs({ accountId, certificationNumbers: ["12345678", "999"] })).toEqual(
      [{ gradingCompany: "PSA", certificationNumber: "12345678" }],
    );
    await held("inv_other", "CGC", "12345678", 1, "acc_other");
    expect(
      await services.listedSlabs.addListedSlab(slab({ selectedOptions: options("cgc", "9") }), context),
    ).toMatchObject({
      outcome: "added",
    });
    expect(
      await services.listedSlabs.addListedSlab(slab({ source: "ebay:sandbox:2", certificationNumber: "999" }), context),
    ).toMatchObject({ outcome: "added" });
  });

  describe("one certificate, one item in stock", () => {
    const attempt = () => withInventoryMutationAttempt(context, randomUUID());
    const byHand = (certificationNumber: string, company = "psa") =>
      services.items.createItem(
        {
          accountId,
          catalogItemId: "cat_card",
          selectedOptions: options(company, "10"),
          certificationNumber,
          storageLocationId: "loc_shelf",
          totalQuantity: 1,
        },
        attempt(),
      );
    const byListing = (certificationNumber: string) =>
      services.items.ensureListingStock(
        {
          accountId,
          catalogItemId: "cat_card",
          selectedOptions: options("psa", "10"),
          gradedCard: {
            gradingCompany: "PSA",
            grade: "10",
            certificationNumber,
            population: null,
            conditionDescriptors: [],
          },
          quantity: 1,
          shipFromAddress: address,
        },
        attempt(),
      );
    const change = (itemId: string, quantityDelta: number) =>
      services.items.adjustItem({ accountId, itemId, quantityDelta, reason: "Counted again" }, attempt());
    const items = async () => (await events()).filter(({ event_type }) => event_type === "inventory.item.created");
    const holders = async () =>
      (
        await pools.inventory.query<{ certificate: string; item_id: string }>(
          "SELECT certificate,item_id FROM inventory_certificate_holders ORDER BY certificate,item_id",
        )
      ).rows;

    it("leaves one item when all three ways to add it run at the same moment", async () => {
      // The projection never runs here, so only the record can tell them apart.
      await byListing("1");
      for (const number of ["500", "501", "502", "503"]) {
        const before = (await items()).length;
        const [hand, listing, ebay] = await Promise.allSettled([
          byHand(number),
          byListing(" #" + number),
          services.listedSlabs.addListedSlab(slab({ source: number, certificationNumber: number }), context),
        ]);
        expect((await items()).length - before).toBe(1);
        const refusals = [hand, listing].flatMap((answer) => (answer.status === "rejected" ? [answer.reason] : []));
        for (const refusal of refusals)
          expect(String(refusal)).toMatch(/PSA certification number .*50\d is already in your inventory\./u);
        const added = ebay.status === "fulfilled" && ebay.value.outcome === "added";
        if (!added) expect(ebay).toMatchObject({ value: { outcome: "refused", reason: "certificate" } });
        expect(refusals).toHaveLength(added ? 2 : 1);
      }
    });

    it("lets a sold card come back as a new item, and the old item only once that one is gone", async () => {
      const first = await byHand("12345678");
      await expect(byHand("# 1234 5678")).rejects.toThrow("already in your inventory");
      await change(first.itemId, -1);
      const second = await byHand("12345678");
      expect(second.itemId).not.toBe(first.itemId);
      const raised = change(first.itemId, 1);
      await expect(raised).rejects.toThrow("already in your inventory");
      // An import answers this error on the one row that raised the item.
      await expect(raised).rejects.toBeInstanceOf(ImportRowStockRefused);
      await change(second.itemId, -1);
      await change(first.itemId, 1);
      expect(await holders()).toEqual([{ certificate: "12345678", item_id: first.itemId }]);
      await expect(byListing("12345678")).rejects.toThrow("already in your inventory");
    });

    it("finds an item stored without a record, and believes its own events over a list that lags", async () => {
      const first = await byHand("12345678");
      const [created] = await events();
      await buildInventoryItemProjectionHandlers(pools.inventory)["inventory.item.created"]!({
        data: created!.payload,
        streamVersion: 1,
        timing: { recordedAt: "2026-12-28T00:00:00Z" },
      } as never);
      await pools.inventory.query("DELETE FROM inventory_certificate_holders");
      await expect(byListing("12345678")).rejects.toThrow("already in your inventory");
      expect(await holders()).toEqual([]);
      // Sold, while the list still shows one.
      await change(first.itemId, -1);
      expect(await byListing("12345678")).toMatchObject({ createdInventoryItem: true });
    });

    it("refuses in fixed words when the other item's events can't be read, so an import refuses that row alone", async () => {
      const first = await byHand("12345678");
      await change(first.itemId, 1);
      await pools.inventory.query("DELETE FROM event_store_events WHERE stream_id = $1 AND stream_version = 1", [
        "inventory.item-" + first.itemId,
      ]);
      const refusal = await byHand("12345678").catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ImportRowStockRefused);
      expect((refusal as Error).message).toBe(
        "Another item has this certification number and we can't read its stock history, so this one can't come into stock. Contact support.",
      );
      expect((await holders()).map(({ item_id }) => item_id)).toEqual([first.itemId]);
    });

    describe("several items in one append", () => {
      const creation = async (itemId: string, certificationNumber: string): Promise<AppendToStreamInput> => {
        const template = (await items())[0]!.payload;
        return {
          streamId: `inventory.item-${itemId}`,
          expectedVersion: "no_stream",
          events: [
            {
              eventType: "inventory.item.created",
              payload: {
                ...template,
                itemId,
                gradedCard: { ...(template.gradedCard as object), certificationNumber },
              } as never,
            },
          ],
          context,
        };
      };
      const adjustment = (itemId: string, quantityDelta: number): AppendToStreamInput => ({
        streamId: `inventory.item-${itemId}`,
        expectedVersion: "any",
        events: [
          {
            eventType: "inventory.item.adjusted",
            payload: { itemId, quantityDelta, reason: "Counted again" } as never,
          },
        ],
        context,
      });
      const stored = async () => (await events()).length;

      it("refuses two of them with one certificate, new or raised, and stores neither", async () => {
        const first = await byHand("12345678");
        await change(first.itemId, -1);
        const before = await stored();
        for (const inputs of [
          [await creation("inv_a", "700"), await creation("inv_b", "# 7 00")],
          [adjustment(first.itemId, 1), await creation("inv_b", "12345678")],
          [await creation("inv_b", "12345678"), adjustment(first.itemId, 1)],
        ])
          await expect(services.appendToStreams(inputs)).rejects.toThrow("already in your inventory");
        expect(await stored()).toBe(before);
        expect(await holders()).toEqual([{ certificate: "12345678", item_id: first.itemId }]);
      });

      it("goes by what each item has once all of it is stored", async () => {
        const first = await byHand("12345678");
        // The card moves from one item to another, in either order.
        await services.appendToStreams([adjustment(first.itemId, -1), await creation("inv_b", "12345678")]);
        await services.appendToStreams([adjustment(first.itemId, 1), adjustment("inv_b", -1)]);
        expect(await holders()).toEqual([{ certificate: "12345678", item_id: first.itemId }]);
        // One in stock without a record, which gains nothing here, still has its card.
        await pools.inventory.query("DELETE FROM inventory_certificate_holders");
        await expect(services.appendToStreams([adjustment(first.itemId, 1), adjustment("inv_b", 1)])).rejects.toThrow(
          "already in your inventory",
        );
        await services.appendToStreams([await creation("inv_c", "701"), await creation("inv_d", "702")]);
        expect((await holders()).map(({ item_id }) => item_id)).toEqual(["inv_c", "inv_d"]);
      });

      it("lets two appends with the same certificates in opposite order both finish", async () => {
        await byHand("1");
        const forward = [
          await creation("inv_a1", "801"),
          await creation("inv_a2", "803"),
          await creation("inv_a3", "802"),
        ];
        const backward = [
          await creation("inv_b1", "802"),
          await creation("inv_b2", "803"),
          await creation("inv_b3", "801"),
        ];
        // Holding the one in the middle leaves each append with its first certificate, waiting for the next. A write gives
        // up after five seconds, so on a slow machine this lets go earlier, whether or not both have arrived.
        const blocker = await pools.inventory.connect();
        const both = async () => {
          const appends = Promise.allSettled([services.appendToStreams(forward), services.appendToStreams(backward)]);
          try {
            for (let waiting = 0, until = Date.now() + 3_000; waiting < 2 && Date.now() < until; ) {
              const { rows } = await blocker.query<{ waiting: number }>(
                `SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks WHERE NOT granted
                 AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`,
              );
              waiting = rows[0]!.waiting;
            }
          } finally {
            await blocker.query("ROLLBACK");
            blocker.release();
          }
          return appends;
        };
        await blocker.query("BEGIN");
        await blocker.query("INSERT INTO inventory_certificate_holders VALUES ('acc_slabs','PSA','803','inv_blocker')");
        const answers = await both();
        expect(answers.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
        const refusal = answers.find((answer) => answer.status === "rejected") as PromiseRejectedResult;
        expect(String(refusal.reason)).toContain("already in your inventory");
        expect(await items()).toHaveLength(4);
      }, 20_000);

      it("never reaches this from counting many cards in, which takes no graded card", async () => {
        const line = { catalogItemId: "cat_card", selectedOptions: options("psa", "10"), quantity: 1 };
        await expect(
          services.items.intakeStock({ accountId, storageLocationId: "loc_shelf", lines: [line, line] }, attempt()),
        ).rejects.toThrow("Add a graded card on its own");
        expect(await events()).toEqual([]);
      });
    });

    it("keeps nothing for text that names no card, and tells grading companies apart", async () => {
      for (const [number, company] of [["777", "psa"], ["777", "cgc"], ["N/A"], ["N/A"], ["000"], ["000"]] as const)
        await byHand(number, company);
      expect(await items()).toHaveLength(6);
      expect(await holders()).toHaveLength(2);
    });

    it("records the items already in stock a few at a time and counts the certificates held twice", async () => {
      await held("inv_1", "PSA", "1", 1);
      await held("inv_2", "psa", "# 1", 2);
      await held("inv_3", "PSA", "3", 1);
      await held("inv_4", "PSA", "4", 0);
      await held("inv_5", "PSA", "N/A", 1);
      await held("inv_6", "PSA", "1", 1, "acc_other");
      const twice = { heldTwice: 1, examples: [{ accountId, gradingCompany: "PSA", itemIds: ["inv_1", "inv_2"] }] };
      for (const recorded of [2, 1, 0])
        expect(await recordHeldCertificates(pools.inventory, 2)).toEqual({ recorded, ...twice });
      expect((await holders()).map(({ item_id }) => item_id)).toEqual(["inv_1", "inv_6", "inv_3"]);
      expect(await events()).toEqual([]);
    });
  });

  it.each([
    ["location", { storageLocationId: "loc_missing" }],
    ["location", { storageLocationId: "loc_old" }],
    ["location", { storageLocationId: "loc_bare" }],
    ["location", { storageLocationId: "loc_other" }],
    ["card", { catalogItemId: "cat_missing" }],
    ["card", { catalogItemId: "cat_draft" }],
    ["card", { catalogItemId: "cat_box" }],
    ["card", { selectedOptions: options("psa", "11") }],
    ["card", { selectedOptions: [{ dimensionId: "form", optionId: "raw" }] }],
  ] as const)("names the %s when that is what stops it, and writes nothing: %j", async (reason, change) => {
    expect(await services.listedSlabs.addListedSlab(slab(change), context)).toEqual({ outcome: "refused", reason });
    expect(await events()).toEqual([]);
    expect(await drafts()).toEqual([]);
  });

  it("keeps neither the item nor the draft when one of them can't be stored", async () => {
    await pools.inventory.query(
      "ALTER TABLE inventory_import_draft_listing_outbox ADD CONSTRAINT refuse_all CHECK (false) NOT VALID",
    );
    await expect(services.listedSlabs.addListedSlab(slab(), context)).rejects.toThrow("refuse_all");
    expect(await events()).toEqual([]);
  });

  it("refuses to add for another account than the one asking", async () => {
    await expect(
      services.listedSlabs.addListedSlab(slab({ accountId: "acc_other" as never }), context),
    ).rejects.toThrow("not authorized");
  });
});
