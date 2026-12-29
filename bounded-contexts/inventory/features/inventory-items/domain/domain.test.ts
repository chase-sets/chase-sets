import { describe, expect, it } from "vitest";
import { decideInventoryItem, evolveInventoryItem, initialInventoryItemState } from "./domain";
import type { ReceiptCost } from "./receipt-cost";

const unknownAcquisition = {
  acquisitionOccurrence: { kind: "unknown" as const },
  commandOccurredAt: "2026-09-07T06:00:00Z",
};

describe("inventory item domain", () => {
  it("retains only supplied native adjustment keys and emits no nested CSAT facts", () => {
    const created = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_native" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1" as never,
      productId: "cat_1::" as never,
      storageLocationId: "loc_1",
      totalQuantity: 10,
    });
    expect(created[0]?.data).not.toHaveProperty("csatOutcomeFact");
    const state = created.reduce(evolveInventoryItem, initialInventoryItemState);
    for (const quantityDelta of [-1, 1]) {
      for (const requestIdempotencyKey of [undefined, "supplied-key"]) {
        const [adjusted] = decideInventoryItem(state, {
          type: "AdjustInventoryItemQuantity",
          quantityDelta,
          heldQuantity: 0,
          reason: "Correction",
          ...(quantityDelta > 0 ? unknownAcquisition : {}),
          ...(requestIdempotencyKey !== undefined ? { requestIdempotencyKey } : {}),
        });
        expect(adjusted?.data).not.toHaveProperty("csatOutcomeFact");
        if (requestIdempotencyKey === undefined) expect(adjusted?.data).not.toHaveProperty("requestIdempotencyKey");
        else expect(adjusted?.data).toHaveProperty("requestIdempotencyKey", requestIdempotencyKey);
      }
    }
    const offline = decideInventoryItem(state, {
      type: "RecordOfflineSale",
      quantity: 1,
      heldQuantity: 0,
      channel: "in-store",
      recordedAt: unknownAcquisition.commandOccurredAt,
      requestIdempotencyKey: "offline-key",
    });
    expect(offline[0]?.data).toHaveProperty("requestIdempotencyKey", "offline-key");
    expect(offline.every((event) => !("csatOutcomeFact" in event.data))).toBe(true);
  });
  it("refuses a total above what can be recorded and a change without a reason", () => {
    const most = 2_147_483_647;
    const create = (totalQuantity: number) =>
      decideInventoryItem(initialInventoryItemState, {
        type: "CreateInventoryItem",
        ...unknownAcquisition,
        itemId: "inv_many" as never,
        accountId: "acc_1" as never,
        catalogItemId: "cat_1" as never,
        productId: "cat_1::" as never,
        storageLocationId: "loc_1",
        totalQuantity,
      });
    const adjust = (total: number, quantityDelta: number, reason = "Correction") =>
      decideInventoryItem(
        { ...create(1).reduce(evolveInventoryItem, initialInventoryItemState), totalQuantity: total },
        {
          type: "AdjustInventoryItemQuantity",
          quantityDelta,
          heldQuantity: 0,
          reason,
          ...(quantityDelta > 0 ? unknownAcquisition : {}),
        },
      );
    expect(create(most)[0]?.data).toMatchObject({ totalQuantity: most });
    expect(() => create(most + 1)).toThrow("Inventory mutation quantity is invalid.");
    expect(adjust(most - 1, 1)).toHaveLength(1);
    expect(() => adjust(most, 1)).toThrow("Inventory mutation quantity is invalid.");
    // An item already above it can still be brought down.
    expect(adjust(most + 10, -1)).toHaveLength(1);
    for (const reason of ["", " \n"])
      for (const delta of [1, -1]) expect(() => adjust(5, delta, reason)).toThrow("Choose why the quantity changed.");
    for (const delta of [1, -1])
      expect(() => adjust(5, delta, " return-restocked ")).toThrow("Copies from a return go back into stock");
  });
  it("requires a source-authored uppercase currency alongside every acquisition amount", () => {
    const create = {
      type: "CreateInventoryItem" as const,
      ...unknownAcquisition,
      itemId: "inv_cost" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1" as never,
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 1,
    };

    expect(() => decideInventoryItem(initialInventoryItemState, { ...create, acquisitionCostAmount: "4.25" })).toThrow(
      /amount and currency/,
    );
    expect(() =>
      decideInventoryItem(initialInventoryItemState, {
        ...create,
        acquisitionCostAmount: "4.25",
        acquisitionCostCurrencyCode: "usd",
      }),
    ).toThrow(/uppercase three-letter/);
    expect(() =>
      decideInventoryItem(initialInventoryItemState, { ...create, acquisitionCostCurrencyCode: "USD" }),
    ).toThrow(/amount and currency/);

    const [created] = decideInventoryItem(initialInventoryItemState, {
      ...create,
      acquisitionCostAmount: "4.25",
      acquisitionCostCurrencyCode: "CAD",
    });
    expect(created?.data).toMatchObject({
      acquisitionCostAmount: "4.25",
      acquisitionCostCurrencyCode: "CAD",
    });
  });

  it("takes an item cost beside a receipt cost only when it is what the dearest copy cost", () => {
    const create = (receiptCost: ReceiptCost, acquisitionCostAmount: string, acquisitionCostCurrencyCode = "USD") =>
      decideInventoryItem(initialInventoryItemState, {
        type: "CreateInventoryItem",
        ...unknownAcquisition,
        itemId: "inv_cost" as never,
        accountId: "acc_1" as never,
        catalogItemId: "cat_1" as never,
        productId: "cat_1::" as never,
        storageLocationId: "loc_1",
        totalQuantity: 3,
        acquisitionCostAmount,
        acquisitionCostCurrencyCode,
        receiptCost,
      })[0]?.data;
    const total = { kind: "actual", currencyCode: "USD", totalAmount: "10.00" } as const;
    expect(create(total, "3.34")).toMatchObject({
      acquisitionCostAmount: "3.34",
      acquisitionCostCurrencyCode: "USD",
      receipt: {
        status: "actual",
        totalCents: "1000",
        allocation: [
          { quantity: 1, unitCents: "334" },
          { quantity: 2, unitCents: "333" },
        ],
      },
    });
    expect(create({ kind: "market-rate-v2", marketUnitAmount: "2.00", deductionCents: 0 }, "1.50")).toMatchObject({
      acquisitionCostAmount: "1.50",
      receipt: { status: "estimated", totalCents: "450" },
    });
    for (const [receiptCost, amount, currency] of [
      [total, "3.33", "USD"],
      [total, "3.34", "CAD"],
      [{ kind: "unknown" }, "3.34", "USD"],
      [{ ...total, totalAmount: "-0.01" }, "0.01", "USD"],
    ] as const) {
      expect(() => create(receiptCost, amount, currency)).toThrow("dearest copy");
    }
  });

  it("keeps retained amount-only events ineligible by evolving their currency as null", () => {
    const retained = evolveInventoryItem(initialInventoryItemState, {
      type: "inventory.item.created",
      data: {
        itemId: "inv_legacy" as never,
        accountId: "acc_1" as never,
        catalogItemId: "cat_1" as never,
        productId: "cat_1::" as never,
        selectedOptions: [],
        gradedCard: null,
        storageLocationId: "loc_1",
        totalQuantity: 1,
        acquisitionCostAmount: "4.25",
      },
    });

    expect(retained.acquisitionCostAmount).toBe("4.25");
    expect(retained.acquisitionCostCurrencyCode).toBeNull();
  });

  it("creates and adjusts an inventory item", async () => {
    const created = await decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 12,
      acquisitionCostAmount: "4.25",
      acquisitionCostCurrencyCode: "USD",
    });
    const createdState = created.reduce(evolveInventoryItem, initialInventoryItemState);
    const adjusted = await decideInventoryItem(createdState, {
      type: "AdjustInventoryItemQuantity",
      quantityDelta: -4,
      heldQuantity: 0,
      reason: "Cycle count",
    });
    const adjustedState = adjusted.reduce(evolveInventoryItem, createdState);

    expect(createdState.totalQuantity).toBe(12);
    expect(adjustedState.totalQuantity).toBe(8);
  });

  it("emits the optional typed reason and normalizes a supplied blank note", async () => {
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 12,
    });
    const createdState = evolveInventoryItem(initialInventoryItemState, created!);

    const [adjusted] = decideInventoryItem(createdState, {
      type: "AdjustInventoryItemQuantity",
      quantityDelta: -1,
      heldQuantity: 0,
      reason: "  Damaged during handling  ",
      reasonCode: "damaged",
      note: "   ",
    });

    expect(adjusted?.data).toMatchObject({
      reason: "Damaged during handling",
      reasonCode: "damaged",
      note: null,
    });
  });

  it("leaves optional adjustment fields absent for legacy commands", () => {
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 12,
    });
    const createdState = evolveInventoryItem(initialInventoryItemState, created!);

    const [adjusted] = decideInventoryItem(createdState, {
      type: "AdjustInventoryItemQuantity",
      ...unknownAcquisition,
      quantityDelta: 1,
      heldQuantity: 0,
      reason: "Legacy correction",
    });

    expect(adjusted?.data).not.toHaveProperty("reasonCode");
    expect(adjusted?.data).not.toHaveProperty("note");
    if (adjusted?.type !== "inventory.item.adjusted") throw new Error("Expected an Inventory adjustment event.");
    expect(adjusted.data.acquisitionOccurrence).toEqual({ kind: "unknown" });
  });

  it("captures known acquisition occurrence on create and positive adjustment without using command time", () => {
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 1,
      acquisitionOccurrence: {
        kind: "occurred",
        occurredAt: "2026-09-01T05:00:00-05:00",
        source: "seller-supplied",
      },
      commandOccurredAt: "2026-09-07T06:00:00Z",
    });
    if (created?.type !== "inventory.item.created") throw new Error("Expected an Inventory created event.");
    expect(created.data.acquisitionOccurrence).toEqual({
      kind: "occurred",
      occurredAt: "2026-09-01T05:00:00-05:00",
      source: "seller-supplied",
    });

    const state = evolveInventoryItem(initialInventoryItemState, created!);
    const [adjusted] = decideInventoryItem(state, {
      type: "AdjustInventoryItemQuantity",
      quantityDelta: 2,
      heldQuantity: 0,
      reason: "Import intake",
      acquisitionOccurrence: {
        kind: "occurred",
        occurredAt: "2026-09-02T10:00:00Z",
        source: "import-supplied",
      },
      commandOccurredAt: "2026-09-07T06:00:00Z",
    });
    if (adjusted?.type !== "inventory.item.adjusted") throw new Error("Expected an Inventory adjustment event.");
    expect(adjusted.data.acquisitionOccurrence).toMatchObject({
      occurredAt: "2026-09-02T10:00:00Z",
      source: "import-supplied",
    });
  });

  it("rejects missing, timezone-less, future, and reduction acquisition claims", () => {
    const create = {
      type: "CreateInventoryItem" as const,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1" as never,
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 1,
      commandOccurredAt: "2026-09-07T06:00:00Z",
    };
    expect(() => decideInventoryItem(initialInventoryItemState, create as never)).toThrow(/explicit acquisition/);
    expect(() =>
      decideInventoryItem(initialInventoryItemState, {
        ...create,
        acquisitionOccurrence: {
          kind: "occurred",
          occurredAt: "2026-09-01T05:00:00",
          source: "seller-supplied",
        },
      }),
    ).toThrow(/timezone-bearing/);
    expect(() =>
      decideInventoryItem(initialInventoryItemState, {
        ...create,
        acquisitionOccurrence: {
          kind: "occurred",
          occurredAt: "2026-09-08T05:00:00Z",
          source: "seller-supplied",
        },
      }),
    ).toThrow("Purchase date is in the future. Check the date.");
    expect(() =>
      decideInventoryItem(initialInventoryItemState, {
        ...create,
        acquisitionOccurrence: {
          kind: "occurred",
          occurredAt: "0026-09-01T05:00:00Z",
          source: "seller-supplied",
        },
      }),
    ).toThrow("Purchase date is before 1900. Check the year.");

    const [created] = decideInventoryItem(initialInventoryItemState, {
      ...create,
      acquisitionOccurrence: { kind: "unknown" },
    });
    const state = evolveInventoryItem(initialInventoryItemState, created!);
    expect(() =>
      decideInventoryItem(state, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: 1,
        heldQuantity: 0,
        reason: "Intake",
        acquisitionOccurrence: {
          kind: "occurred",
          occurredAt: "0026-09-01T05:00:00Z",
          source: "import-supplied",
        },
        commandOccurredAt: "2026-09-07T06:00:00Z",
      }),
    ).toThrow("Purchase date is before 1900. Check the year.");
    expect(() =>
      decideInventoryItem(state, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: -1,
        heldQuantity: 0,
        reason: "Reduction",
        acquisitionOccurrence: { kind: "unknown" },
      }),
    ).toThrow(/reductions cannot claim/);
  });

  it("rejects adjustments below committed held quantity", async () => {
    const created = await decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 5,
    });
    const createdState = created.reduce(evolveInventoryItem, initialInventoryItemState);

    expect(
      decideInventoryItem(createdState, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: -2,
        heldQuantity: 3,
        reason: "Cycle count",
      }),
    ).toHaveLength(1);
    expect(() =>
      decideInventoryItem(createdState, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: -3,
        heldQuantity: 3,
        reason: "Cycle count",
      }),
    ).toThrow("3 units are committed to open orders.");
    expect(() =>
      decideInventoryItem(createdState, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: -4,
        heldQuantity: 4,
        reason: "Cycle count",
      }),
    ).toThrow("4 units are committed to open orders.");
  });

  it("records one applied offline sale as an adjustment plus a per-unit sale fact", () => {
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_1" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 5,
      acquisitionCostAmount: "75.00",
      acquisitionCostCurrencyCode: "USD",
    });
    const createdState = evolveInventoryItem(initialInventoryItemState, created!);

    const events = decideInventoryItem(createdState, {
      type: "RecordOfflineSale",
      quantity: 3,
      heldQuantity: 0,
      salePriceAmount: "125.00",
      channel: "in-store",
      note: " Counter sale ",
      recordedAt: "2026-08-25T20:00:00.000Z",
    });

    expect(events).toEqual([
      expect.objectContaining({
        type: "inventory.item.adjusted",
        data: expect.objectContaining({
          itemId: "inv_1",
          quantityDelta: -3,
          reason: "Offline sale",
          reasonCode: "sold-offline",
          note: "Counter sale",
        }),
      }),
      {
        type: "inventory.item.offline-sale-recorded",
        data: {
          itemId: "inv_1",
          quantity: 3,
          salePriceAmount: "125.00",
          channel: "in-store",
          storageLocationId: "loc_1",
          acquisitionCostAmount: "75.00",
          recordedAt: "2026-08-25T20:00:00.000Z",
        },
      },
    ]);
    expect(events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ salePriceAmount: "375.00" }) }),
      ]),
    );
  });

  it("fences the external-channel reason behind its dedicated Inventory command", () => {
    const state = {
      ...initialInventoryItemState,
      id: "inv_1" as never,
      accountId: "acc_1" as never,
      storageLocationId: "loc_1",
      totalQuantity: 3,
    };
    expect(() =>
      decideInventoryItem(state, {
        type: "AdjustInventoryItemQuantity",
        quantityDelta: -1,
        heldQuantity: 0,
        reason: "Forged channel sale",
        reasonCode: "sold-external-channel",
      }),
    ).toThrow("require the Inventory-owned external sale command");
    expect(
      decideInventoryItem(state, {
        type: "RecordExternalChannelSaleAdjustment",
        quantity: 1,
        heldQuantity: 0,
      }),
    ).toEqual([
      {
        type: "inventory.item.adjusted",
        data: {
          itemId: "inv_1",
          quantityDelta: -1,
          reason: "External channel sale",
          reasonCode: "sold-external-channel",
          sourceRef: null,
        },
      },
    ]);
  });

  it("rejects invalid offline-sale quantity, price, channel, and held floors", () => {
    const state = {
      ...initialInventoryItemState,
      id: "inv_1" as never,
      accountId: "acc_1" as never,
      storageLocationId: "loc_1",
      totalQuantity: 3,
    };
    const valid = {
      type: "RecordOfflineSale" as const,
      quantity: 1,
      heldQuantity: 0,
      salePriceAmount: "1.00",
      channel: "other" as const,
      recordedAt: "2026-08-25T20:00:00.000Z",
    };

    expect(() => decideInventoryItem(state, { ...valid, quantity: 0 })).toThrow("positive whole-number");
    expect(() => decideInventoryItem(state, { ...valid, quantity: 1.5 })).toThrow("positive whole-number");
    expect(() => decideInventoryItem(state, { ...valid, salePriceAmount: "10000000000.00" })).toThrow();
    expect(() => decideInventoryItem(state, { ...valid, channel: "other-marketplace" as never })).toThrow(
      "supported channel",
    );
    expect(() => decideInventoryItem(state, { ...valid, quantity: 2, heldQuantity: 2 })).toThrow(
      "2 units are committed",
    );
  });

  it("keeps graded card details on the inventory item", async () => {
    const created = await decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      ...unknownAcquisition,
      itemId: "inv_graded" as never,
      accountId: "acc_1" as never,
      catalogItemId: "cat_1",
      productId: "cat_1::form:graded|grading-company:psa|grade:gem-mint-10" as never,
      selectedOptions: [],
      gradedCard: {
        gradingCompany: "PSA",
        grade: "Gem Mint 10",
        certificationNumber: " 12345678 ",
        population: {
          populationAtGrade: 24,
          populationHigher: 0,
          source: "PSA population report",
          asOf: "2026-04-01",
        },
        conditionDescriptors: ["Encapsulated", "Encapsulated", "Clean slab"],
      },
      storageLocationId: "loc_1",
      totalQuantity: 1,
      acquisitionCostAmount: "40.00",
      acquisitionCostCurrencyCode: "USD",
    });
    const createdState = created.reduce(evolveInventoryItem, initialInventoryItemState);

    expect(createdState.gradedCard).toEqual({
      gradingCompany: "PSA",
      grade: "Gem Mint 10",
      certificationNumber: "12345678",
      population: {
        populationAtGrade: 24,
        populationHigher: 0,
        source: "PSA population report",
        asOf: "2026-04-01",
      },
      conditionDescriptors: ["Encapsulated", "Clean slab"],
    });
  });
});
