import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as inventoryModule } from "../index";
import type { InventoryServices } from "../support/runtime-support/services";
import {
  inventoryMutationAttemptFromSource,
  withInventoryMutationAttempt,
  withInventoryMutationTargetAccount,
} from "../support/runtime-support/mutation-attempt";

/** Inventory's own record of the reservation, which decides whatever the order recorded. */
const confirmedReservation = {
  reservationRequestId: "rsv_1",
  orderId: "ord_1",
  sellerAccountId: "acc_seller",
  inventoryItemId: "inv_1",
  quantity: 1,
  holdId: "hld_1",
  status: "confirmed",
};

function createMutationExecutor() {
  const execute: InventoryServices["mutations"]["execute"] = async (
    _family,
    _targetId,
    _accountId,
    _params,
    _context,
    work,
  ) => work();
  return vi.fn(execute);
}

function createCancellationEvent(
  reason: string,
  recorded: Readonly<{ status: string; holdId: string | null }> = { status: "confirmed", holdId: "hld_1" },
  packingStartedAt?: string,
): TransportEvent {
  return buildTransportEvent(
    "ordering.order.cancelled",
    {
      orderId: "ord_1",
      cancelledAt: "2026-03-31T01:00:00.000Z",
      reason,
      ...(packingStartedAt ? { packingStartedAt } : {}),
      buyerEmail: "buyer@example.com",
      reservationRequests: [
        {
          reservationRequestId: "rsv_1",
          inventoryItemId: "inv_1",
          sellerAccountId: "acc_seller",
          quantity: 1,
          ...recorded,
        },
      ],
    },
    {
      id: "evt_order_cancelled",
      streamId: "ordering.order-ord_1",
      streamVersion: 3,
      globalPosition: "3",
      tenantId: "tenant_1",
      audit: { performedByUserId: "usr_system", forAccountId: null },
      trace: { traceId: "trace_1" },
      timing: { occurredAt: "2026-03-31T01:00:00.000Z", recordedAt: "2026-03-31T01:00:00.000Z" },
    },
  );
}

function getOrderingCancellationHandler(services: InventoryServices) {
  const subscription = (inventoryModule.buildSubscriptions?.(services) ?? []).find(
    (candidate) => candidate.subscriptionName === "inventory.order-reservation-workflow",
  );
  const handler = subscription?.handlers["ordering.order.cancelled"];

  if (!handler) {
    throw new Error("Inventory ordering cancellation subscription handler was not registered.");
  }

  return handler;
}

describe("inventory ordering cancellation subscription", () => {
  it("releases confirmed holds with the payment-deadline reason", async () => {
    const releaseHold = vi.fn(async () => ({ holdId: "hld_1", version: 2 }));
    const reservationCommandHandler = vi.fn(async () => ({ version: 2, storedEvents: [] }));
    const markPending = vi.fn();
    const executeMutation = createMutationExecutor();
    const services = {
      mutations: { execute: executeMutation },
      holds: {
        getHoldState: vi.fn(async () => ({ status: "active" })),
        releaseHold,
      },
      reservations: {
        getReservationState: vi.fn(async () => confirmedReservation),
        commandHandler: reservationCommandHandler,
      },
      restockDecisions: { markPending },
      appendToStreams: vi.fn(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      projectors: [],
      pool: {},
    } as unknown as InventoryServices;

    await getOrderingCancellationHandler(services)(createCancellationEvent("payment-deadline"));

    const event = createCancellationEvent("payment-deadline");
    const attemptedContext = withInventoryMutationAttempt(
      withInventoryMutationTargetAccount(
        { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
        "acc_seller",
      ),
      inventoryMutationAttemptFromSource(event.id, "release/rsv_1"),
    );
    expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
      "hold-release",
      "hld_1",
      "acc_seller",
      { accountId: "acc_seller", holdId: "hld_1", releaseReason: "payment-deadline" },
      attemptedContext,
      expect.any(Function),
    );
    expect(releaseHold).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        holdId: "hld_1",
        releaseReason: "payment-deadline",
      }),
      expect.anything(),
    );
    expect(reservationCommandHandler).toHaveBeenCalledWith({
      streamId: "inventory.reservation-rsv_1",
      command: {
        type: "ReleaseInventoryReservation",
        releasedAt: "2026-03-31T01:00:00.000Z",
        releaseReason: "payment-deadline",
      },
      context: expect.objectContaining({
        tenantId: "tenant_1",
      }),
    });
    expect(markPending).not.toHaveBeenCalled();
  });

  it.each([{ status: "released" }, { status: "expired" }, null])(
    "releases only the reservation when its hold no longer holds stock (%j)",
    async (hold) => {
      const releaseHold = vi.fn();
      const reservationCommandHandler = vi.fn(async () => ({ version: 2, storedEvents: [] }));
      const services = {
        mutations: { execute: createMutationExecutor() },
        holds: { getHoldState: vi.fn(async () => hold), releaseHold },
        reservations: {
          getReservationState: vi.fn(async () => confirmedReservation),
          commandHandler: reservationCommandHandler,
        },
        restockDecisions: { markPending: vi.fn() },
        appendToStreams: vi.fn(),
        db: { query: vi.fn(async () => ({ rows: [] })) },
        projectors: [],
        pool: {},
      } as unknown as InventoryServices;

      await getOrderingCancellationHandler(services)(createCancellationEvent("buyer-cancelled"));

      expect(releaseHold).not.toHaveBeenCalled();
      expect(reservationCommandHandler).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ streamId: "inventory.reservation-rsv_1" }),
      );
    },
  );

  function releasingServices(
    getHoldState: () => Promise<unknown>,
    ...reservations: readonly [object, ...object[]] | readonly []
  ) {
    const remaining = [...reservations];
    const releaseHold = vi.fn(async () => ({ holdId: "hld_1", version: 2 }));
    const commandHandler = vi.fn(async () => ({ version: 2, storedEvents: [] }));
    const services = {
      mutations: { execute: createMutationExecutor() },
      holds: { getHoldState: vi.fn(getHoldState), releaseHold },
      reservations: {
        getReservationState: vi.fn(async () => remaining.shift() ?? confirmedReservation),
        commandHandler,
      },
      restockDecisions: { markPending: vi.fn() },
      appendToStreams: vi.fn(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      projectors: [],
      pool: {},
    } as unknown as InventoryServices;
    return { services, releaseHold, commandHandler };
  }

  it("releases a hold the order was cancelled without recording", async () => {
    const { services, releaseHold, commandHandler } = releasingServices(async () => ({ status: "active" }));

    await getOrderingCancellationHandler(services)(
      createCancellationEvent("inventory-unavailable", { status: "pending", holdId: null }),
    );

    expect(releaseHold).toHaveBeenCalledExactlyOnceWith(
      { accountId: "acc_seller", holdId: "hld_1", releaseReason: "order-cancelled" },
      expect.anything(),
    );
    expect(commandHandler).toHaveBeenCalledTimes(1);
  });

  it.each(["rejected", "released", null])("leaves a reservation that is %s alone", async (status) => {
    const { services, releaseHold, commandHandler } = releasingServices(async () => ({ status: "active" }), {
      ...confirmedReservation,
      status,
    });

    await getOrderingCancellationHandler(services)(createCancellationEvent("buyer-cancelled"));

    expect(releaseHold).not.toHaveBeenCalled();
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("retries when the hold ends during the cancel, and reports any other failure as it is", async () => {
    const failure = new Error("Only active holds can be released.");
    for (const [after, transient] of [
      ["consumed", true],
      ["active", false],
    ] as const) {
      const statuses = ["active", after];
      const { services, releaseHold } = releasingServices(async () => ({ status: statuses.shift() }));
      releaseHold.mockRejectedValue(failure);

      const error = await Promise.resolve(
        getOrderingCancellationHandler(services)(createCancellationEvent("buyer-cancelled")),
      ).then(
        () => null,
        (reason: unknown) => reason,
      );

      expect(isTransientProjectionError(error)).toBe(transient);
      expect(transient ? (error as Error).cause : error).toBe(failure);
    }
  });

  it("retries when a hold collision released the reservation between the two reads", async () => {
    const { services, releaseHold, commandHandler } = releasingServices(
      async () => ({ status: "released" }),
      confirmedReservation,
      { ...confirmedReservation, status: "released" },
    );
    commandHandler.mockRejectedValue(new Error("Only confirmed inventory reservations can be released."));

    await expect(
      getOrderingCancellationHandler(services)(createCancellationEvent("buyer-cancelled")),
    ).rejects.toSatisfy(isTransientProjectionError);
    expect(releaseHold).not.toHaveBeenCalled();
  });

  it("asks the seller about the stock of a packed order that was lost in a dispute", async () => {
    const calls: string[] = [];
    const releaseHold = vi.fn(async () => ({ holdId: "hld_1", version: 2 }));
    const consume = vi.fn(async () => {
      calls.push("consume");
      return { version: 2, storedEvents: [] };
    });
    const markPending = vi.fn(async () => {
      calls.push("ask");
      return { decisionId: "rstk_1", version: 1 };
    });
    const services = {
      mutations: { execute: createMutationExecutor() },
      holds: { getHoldState: vi.fn(async () => ({ status: "active" })), releaseHold, commandHandler: consume },
      reservations: {
        getReservationState: vi.fn(async () => confirmedReservation),
        commandHandler: vi.fn(async () => ({ version: 2, storedEvents: [] })),
      },
      restockDecisions: { markPending },
      appendToStreams: vi.fn(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      projectors: [],
      pool: {},
    } as unknown as InventoryServices;
    const cancel = getOrderingCancellationHandler(services);

    await cancel(createCancellationEvent("payment-dispute-lost", undefined, "2026-03-30T12:00:00.000Z"));

    expect(calls).toEqual(["consume", "ask"]);
    expect(consume).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        streamId: "inventory.hold-hld_1",
        command: expect.objectContaining({ type: "ConsumeInventoryHold", consumedAt: "2026-03-31T01:00:00.000Z" }),
      }),
    );
    expect(markPending).toHaveBeenCalledWith(
      expect.objectContaining({ source: "order-cancelled-after-dispatch", returnReason: "payment-dispute-lost" }),
      expect.anything(),
    );
    expect(releaseHold).not.toHaveBeenCalled();

    // Nobody had begun to pack it: the stock goes back on sale at once, as for any other cancellation.
    calls.length = 0;
    await cancel(createCancellationEvent("payment-dispute-lost"));
    expect(calls).toEqual([]);
    expect(releaseHold).toHaveBeenCalledOnce();
  });

  it("routes consumed holds to a restock decision instead of releasing stock", async () => {
    const releaseHold = vi.fn();
    const reservationCommandHandler = vi.fn();
    const markPending = vi.fn(async () => ({ decisionId: "rstk_1", version: 1 }));
    const executeMutation = createMutationExecutor();
    const services = {
      mutations: { execute: executeMutation },
      holds: {
        getHoldState: vi.fn(async () => ({ status: "consumed" })),
        releaseHold,
      },
      reservations: {
        getReservationState: vi.fn(async () => confirmedReservation),
        commandHandler: reservationCommandHandler,
      },
      restockDecisions: { markPending },
      appendToStreams: vi.fn(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      projectors: [],
      pool: {},
    } as unknown as InventoryServices;

    await getOrderingCancellationHandler(services)(createCancellationEvent("buyer-returned"));

    expect(markPending).toHaveBeenCalledWith(
      {
        accountId: "acc_seller",
        orderId: "ord_1",
        itemId: "inv_1",
        quantity: 1,
        reservationRequestId: "rsv_1",
        source: "order-cancelled-after-dispatch",
        shipmentId: null,
        returnReason: "buyer-returned",
        pendingAt: "2026-03-31T01:00:00.000Z",
      },
      expect.objectContaining({
        tenantId: "tenant_1",
      }),
    );
    expect(releaseHold).not.toHaveBeenCalled();
    expect(executeMutation).not.toHaveBeenCalled();
    expect(reservationCommandHandler).not.toHaveBeenCalled();
  });
});
