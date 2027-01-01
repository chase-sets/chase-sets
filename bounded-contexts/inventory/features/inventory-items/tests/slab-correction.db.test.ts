import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";
import type { SlabCorrectionPorts } from "../api/slab-correction";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for slab correction DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_slabs" as never;
const context: EventStoreContext = {
  tenantId: "tnt_slabs" as never,
  audit: { performedByUserId: "usr_slabs" as never, forAccountId: accountId },
};
const attempt = () => withInventoryMutationAttempt(context, randomUUID());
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
  dimension("grade", "Grade", ["9.5", "10"], "graded"),
];
const schema: InventoryProductSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};
const options = (grade: string, company = "cgc") => [
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: company },
  { dimensionId: "grade", optionId: grade },
];
const choice = (gradeOptionId: string, companyOptionId = "cgc") => ({ companyOptionId, gradeOptionId });

describeDb("correcting a graded card", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;
  /** What was asked of the card's listings and channels, in order. */
  let asked: string[];
  let channels: { managed: boolean; knowsWithdrawn: boolean; ownListing: boolean };
  let fail: string | null;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "slab_correction");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    asked = [];
    channels = { managed: false, knowsWithdrawn: true, ownListing: false };
    fail = null;
    const step = async <T>(name: string, answer: T) => {
      asked.push(name);
      if (fail === name) {
        fail = null;
        throw new Error(name + " stopped");
      }
      return answer;
    };
    const slabCorrection: SlabCorrectionPorts = {
      listings: {
        readListing: async () => ({ listingId: "lst_open", unfinished: false }),
        withdrawListings: () => step("withdraw", ["lst_old"]),
        remakeDraft: ({ itemId, earlierItemIds }) =>
          step("draft", { listingId: `draft of ${itemId} after ${earlierItemIds.length}`, unfinished: false }),
      },
      channels: {
        readChannels: () => step("channels", channels),
        moveAddedListing: () => step("move eBay listing", undefined),
      },
    };
    services = inventoryModule.createServices(pools.inventory, { slabCorrection });
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf','acc_slabs','Shelf','S1','{}',false)`,
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema)
       VALUES ('cat_card','Dragonite','active',$1)`,
      [JSON.stringify(schema)],
    );
  });

  const project = async () => {
    const handlers = buildInventoryItemProjectionHandlers(pools.inventory);
    const { rows } = await pools.inventory.query<Record<string, never>>(
      "SELECT * FROM event_store_events WHERE starts_with(stream_id,'inventory.item-') ORDER BY global_position",
    );
    for (const row of rows)
      await handlers[row.event_type as string]?.({
        eventId: row.event_id,
        eventType: row.event_type,
        streamId: row.stream_id,
        streamVersion: Number(row.stream_version),
        globalPosition: row.global_position,
        data: row.payload,
        timing: {
          occurredAt: new Date(row.occurred_at!).toISOString(),
          recordedAt: new Date(row.recorded_at!).toISOString(),
        },
      } as never);
  };
  const add = async (change: object = {}) =>
    (
      await services.items.createItem(
        {
          accountId,
          catalogItemId: "cat_card",
          selectedOptions: options("9.5"),
          certificationNumber: "12345678",
          storageLocationId: "loc_shelf",
          totalQuantity: 1,
          acquisitionCostAmount: "40.00",
          acquisitionCostCurrencyCode: "USD",
          acquisitionOccurrence: {
            kind: "occurred",
            occurredAt: "2026-03-01T00:00:00.000Z",
            source: "seller-supplied",
          },
          ...change,
        } as never,
        attempt(),
      )
    ).itemId as string;
  const correct = (itemId: string, change: object = {}) =>
    services.slabCorrections!.correctSlab(
      { accountId, itemId, ...choice("10"), certificationNumber: "12345678", ...change },
      context,
    );
  const read = (itemId: string) => services.slabCorrections!.readSlabCorrection({ accountId, itemId }, context);
  const history = async (itemId: string) =>
    (
      await pools.inventory.query<{ event_type: string; payload: Record<string, unknown> }>(
        "SELECT event_type,payload FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
        ["inventory.item-" + itemId],
      )
    ).rows;
  /** Items in stock with their grade, from the events. */
  const stock = async () => {
    const { rows } = await pools.inventory.query<{ stream_id: string; grade: string | null; quantity: number }>(
      `SELECT stream_id,max(payload->'gradedCard'->>'grade') AS grade,
         sum(coalesce((payload->>'quantityDelta')::int,(payload->>'totalQuantity')::int,0))::int AS quantity
       FROM event_store_events WHERE starts_with(stream_id,'inventory.item-') GROUP BY stream_id`,
    );
    return rows.filter(({ quantity }) => quantity > 0).map(({ grade, quantity }) => ({ grade, quantity }));
  };
  const itemOf = (result: Awaited<ReturnType<typeof correct>>) => {
    expect(result).toMatchObject({ outcome: "corrected" });
    return (result as Extract<NonNullable<typeof result>, { outcome: "corrected" }>).itemId;
  };

  it("moves the card to an item with the right grade, its cost, purchase date and place", async () => {
    const old = await add();
    const corrected = itemOf(await correct(old));
    expect(asked).toEqual(["withdraw", "channels", "move eBay listing", "draft"]);
    expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    expect((await history(old)).at(-1)).toMatchObject({
      event_type: "inventory.item.adjusted",
      payload: {
        quantityDelta: -1,
        reason: "Card details corrected",
        reasonCode: "correction",
        note: "CGC 10 12345678",
        correctedToItemId: corrected,
      },
    });
    const [created, ...rest] = await history(corrected);
    expect(rest).toEqual([]);
    expect(created!.payload).toMatchObject({
      correctedFromItemId: old,
      totalQuantity: 1,
      storageLocationId: "loc_shelf",
      gradedCard: { gradingCompany: "CGC", grade: "10", certificationNumber: "12345678" },
      acquisitionCostAmount: "40.00",
      acquisitionCostCurrencyCode: "USD",
      acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-03-01T00:00:00.000Z" },
    });
    await project();
    expect(await read(old)).toMatchObject({ refusal: "already-corrected", laterItemId: corrected, grade: "9.5" });
    const now = await read(corrected);
    expect(now).toMatchObject({
      title: "Dragonite",
      company: "CGC",
      grade: "10",
      certificationNumber: "12345678",
      refusal: null,
      earlierItemId: old,
      laterItemId: null,
    });
    expect(now!.choices.map(({ company, grade, current }) => [company, grade, current])).toEqual([
      ["PSA", "9.5", false],
      ["PSA", "10", false],
      ["CGC", "9.5", false],
      ["CGC", "10", true],
    ]);
  });

  it("makes one item however often and however many at once it is asked", async () => {
    const old = await add();
    const answers = await Promise.all([correct(old), correct(old), correct(old)]);
    const first = itemOf(answers[0]!);
    for (const answer of answers) expect(itemOf(answer)).toBe(first);
    expect(itemOf(await correct(old))).toBe(first);
    expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    // Two different corrections at once: one is made, and the other is told so.
    const other = await add({ certificationNumber: "23456789" });
    const both = await Promise.all([
      correct(other, { certificationNumber: "23456789" }),
      correct(other, { certificationNumber: "34567890" }),
    ]);
    expect(both.map((answer) => answer!.outcome).sort()).toEqual(["corrected", "refused"]);
    expect(both.find((answer) => answer!.outcome === "refused")).toMatchObject({ reason: "already-corrected" });
    expect(await stock()).toHaveLength(2);
    // Other details are not what it became, so they are not taken for the same request.
    expect(await correct(old, { certificationNumber: "99999999" })).toEqual({
      outcome: "refused",
      reason: "already-corrected",
      itemId: first,
    });
  });

  it.each(["withdraw", "channels", "move eBay listing", "draft"])("goes on after it stopped at: %s", async (name) => {
    const old = await add();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fail = name;
    const moved = name === "move eBay listing" || name === "draft";
    if (moved) {
      expect(await correct(old)).toMatchObject({
        outcome: "corrected",
        listing: { listingId: null, unfinished: true },
      });
      expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    } else {
      await expect(correct(old)).rejects.toThrow(name + " stopped");
      expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
    }
    const corrected = itemOf(await correct(old));
    expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    expect(asked.slice(-2)).toEqual(["move eBay listing", "draft"]);
    expect(await services.slabCorrections!.remakeSlabDraft({ accountId, itemId: corrected }, context)).toEqual({
      listingId: `draft of ${corrected} after 1`,
      unfinished: false,
    });
  });

  it.each([
    ["Chase Sets still sells it elsewhere", { managed: true }],
    ["the channels have not heard of the withdrawal", { knowsWithdrawn: false }],
  ])("keeps the card as it is while %s", async (_, change) => {
    const old = await add();
    channels = { ...channels, ...change };
    expect(await correct(old)).toEqual({ outcome: "waiting" });
    expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
    channels = { managed: false, knowsWithdrawn: true, ownListing: true };
    itemOf(await correct(old));
  });

  it("refuses without touching a listing", async () => {
    const old = await add();
    await add({ certificationNumber: "77777777" });
    await project();
    expect(await correct(old, choice("9.5"))).toMatchObject({ reason: "unchanged" });
    expect(await correct(old, choice("10", "raw"))).toMatchObject({
      reason: "card",
    });
    expect(await correct(old, choice("8"))).toMatchObject({ reason: "card" });
    expect(await correct(old, { certificationNumber: "77777777" })).toMatchObject({ reason: "certificate" });
    const two = await add({ certificationNumber: null, totalQuantity: 2 });
    expect(await correct(two, { certificationNumber: null })).toMatchObject({ reason: "several" });
    const held = await add({ certificationNumber: "55555555" });
    await project();
    await services.holds.createHold(
      {
        accountId,
        itemId: held,
        quantity: 1,
        purpose: "manual",
        reason: "Set aside",
        notes: null,
        sourceRef: null,
      } as never,
      attempt(),
    );
    expect(await correct(held, { certificationNumber: "55555555" })).toMatchObject({ reason: "held" });
    expect(await read(held)).toMatchObject({ refusal: "held" });
    const sold = await add({ certificationNumber: "66666666" });
    await project();
    await services.items.adjustItem(
      { accountId, itemId: sold, quantityDelta: -1, reason: "Gone", reasonCode: "damaged" } as never,
      attempt(),
    );
    expect(await correct(sold, { certificationNumber: "66666666" })).toMatchObject({ reason: "none-in-stock" });
    expect(asked.filter((name) => name !== "channels")).toEqual([]);
  });

  it("finds a number that came into use in the step that moves the card", async () => {
    const old = await add();
    // The list of items does not show this one yet.
    await add({ certificationNumber: "77777777" });
    expect(await correct(old, { certificationNumber: "77777777" })).toMatchObject({ reason: "certificate" });
    expect(await stock()).toEqual(expect.arrayContaining([{ grade: "9.5", quantity: 1 }]));
  });

  it("corrects only the account's own card, and a corrected card again", async () => {
    const old = await add();
    expect(
      await services.slabCorrections!.readSlabCorrection({ accountId: "acc_other", itemId: old }, context),
    ).toBeNull();
    await expect(correct(old, { accountId: "acc_other" })).rejects.toThrow("not authorized");
    const second = itemOf(await correct(old));
    await project();
    const third = itemOf(await correct(second, choice("9.5")));
    expect(asked.at(-1)).toBe("draft");
    expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
    expect((await history(third))[0]!.payload).toMatchObject({ correctedFromItemId: second });
  });
});
