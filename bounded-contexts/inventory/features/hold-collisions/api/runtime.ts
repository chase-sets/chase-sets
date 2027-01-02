import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import type {
  InventoryAdjustmentReason,
  InventoryChannelSaleSource,
  InventoryOfflineSaleChannel,
} from "@chase-sets/event-core/public-event-payloads";
import { isInventoryOfflineSaleChannel } from "@chase-sets/event-core/public-event-payloads";
import { normalizeMoneyAmount } from "@chase-sets/primitives/money";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { AccountId, EventId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import type { InventoryRuntimeDeps } from "../../../support/runtime-support";
import {
  ensureRecordableStock,
  ensureStockChangeReason,
  InventoryDomainError,
} from "../../../support/runtime-support/common";
import {
  loadInventoryStockHolds,
  validateInventoryItemStockHistory,
  type InventoryStockHold,
} from "../../../support/runtime-support/stock-history";
import {
  claimInventoryAdjustmentIdempotency,
  completeInventoryAdjustmentIdempotency,
  inventoryAdjustmentCommandFingerprint,
  normalizeInventoryAdjustmentNote,
  normalizeInventoryIdempotencyKey,
  releaseInventoryAdjustmentIdempotency,
  type InventoryAdjustmentIdempotencyRow,
} from "../../../support/runtime-support/inventory-adjustment-idempotency";
import {
  decideInventoryItem,
  evolveInventoryItem,
  initialInventoryItemState,
  type InventoryItemEvent,
} from "../../inventory-items/domain/domain";
import type { InventoryOfflineSaleResult } from "../../inventory-items/api/contracts";
import {
  decideInventoryHold,
  evolveInventoryHold,
  initialInventoryHoldState,
  type InventoryHoldEvent,
} from "../../holds/domain/domain";
import { channelSaleHoldId } from "../../holds/domain/channel-sale-hold";
import {
  decideInventoryReservation,
  evolveInventoryReservation,
  initialInventoryReservationState,
  type InventoryReservationEvent,
} from "../../reservations/domain/domain";
import {
  decideInventoryHoldCollision,
  evolveInventoryHoldCollision,
  initialInventoryHoldCollisionState,
  planInventoryHoldCollision,
  type InventoryHoldCollisionMode,
  type InventoryHoldCollisionPlan,
  type InventoryHoldCollisionRecordedEvent,
} from "../domain/domain";
import { correctedItemOf, maximumCorrectedItems } from "../../inventory-items/api/corrected-item";
import { buildInventoryHoldCollisionProjectionHandlers } from "../read-model/projection";
import { InventoryOfflineSaleUnconfirmedError, offlineSaleUnconfirmed } from "./offline-sale-outcome";

export type InventoryHoldCollisionResult = InventoryOfflineSaleResult;
export type { InventoryOfflineSaleResult } from "../../inventory-items/api/contracts";

export type InventoryOfflineSaleReduction = Readonly<{
  idempotencyKey: string;
  salePriceAmount: string | null;
  channel: InventoryOfflineSaleChannel;
}>;

export type InventoryExternalChannelSaleReduction = Readonly<{
  saleStreamId: string;
  storageLocationId: string;
  inventoryAdjustmentEventId: EventId;
  channelSale?: InventoryChannelSaleSource;
  buildTerminalEvent: (
    result: Readonly<{
      appliedQuantity: number;
      refusedQuantity: number;
      protectedOrderIds: readonly string[];
    }>,
  ) => EventRecordToStore;
}>;

export type InventoryHoldCollisionServices = Readonly<{
  reduceItem: (
    params: Readonly<{
      accountId: string;
      itemId: string;
      requestedQuantity: number;
      reason: string;
      reasonCode?: InventoryAdjustmentReason;
      note?: string | null;
      mode?: InventoryHoldCollisionMode;
      actorRole?: string | null;
      offlineSale?: InventoryOfflineSaleReduction;
      externalChannelSale?: InventoryExternalChannelSaleReduction;
    }>,
    context: EventStoreContext,
  ) => Promise<InventoryHoldCollisionResult>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createInventoryHoldCollisionRuntime(deps: InventoryRuntimeDeps): InventoryHoldCollisionServices {
  const itemCodec = createPassthroughDomainEventCodec<InventoryItemEvent>();
  const holdCodec = createPassthroughDomainEventCodec<InventoryHoldEvent>();
  const reservationCodec = createPassthroughDomainEventCodec<InventoryReservationEvent>();
  const collisionCodec = createPassthroughDomainEventCodec<InventoryHoldCollisionRecordedEvent>();
  const { repository: itemRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: itemCodec,
    initialState: () => initialInventoryItemState,
    evolve: evolveInventoryItem,
    decide: decideInventoryItem,
  });
  const { repository: holdRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: holdCodec,
    initialState: () => initialInventoryHoldState,
    evolve: evolveInventoryHold,
    decide: decideInventoryHold,
  });
  const { repository: reservationRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: reservationCodec,
    initialState: () => initialInventoryReservationState,
    evolve: evolveInventoryReservation,
    decide: decideInventoryReservation,
  });
  const appendToStreams = deps.eventStore.appendToStreams;
  if (!appendToStreams) {
    throw new Error("Inventory hold collisions require atomic multi-stream appends.");
  }

  return {
    reduceItem: async (params, context) => {
      // Checked here too: when holds leave nothing to take, the collision is all that gets recorded.
      ensureRecordableStock(params.requestedQuantity);
      ensureStockChangeReason(params.reason, params);
      const mode = params.mode ?? "protect-orders";
      const normalizedNote = params.note === undefined ? undefined : normalizeInventoryAdjustmentNote(params.note);
      const offlineSale = normalizeOfflineSaleReduction(params.offlineSale);
      const externalChannelSale = params.externalChannelSale;
      if (offlineSale && externalChannelSale) {
        throw new InventoryDomainError("A stock reduction cannot be both an offline and external channel sale.");
      }
      if (
        externalChannelSale &&
        (mode !== "protect-orders" || params.actorRole != null || params.reasonCode !== "sold-external-channel")
      ) {
        throw new InventoryDomainError(
          "External channel sales require protect-orders, a null actor role, and reasonCode sold-external-channel.",
        );
      }
      /**
       * A channel can report a sale after the card it sold was corrected. The card is then the later item. Decided from
       * the very history whose version the change is stored against, so a correction in between makes it a conflict.
       */
      async function loadReducedItem(itemId: string, followed = 0) {
        const streamId = `inventory.item-${itemId}`;
        const item = await itemRepository.load(streamId);
        const events = await readCompleteStream(deps.eventStore, { streamId });
        const later = externalChannelSale ? correctedItemOf(events.slice(0, item.version)) : null;
        if (!later) return { itemId, item, events };
        if (followed === maximumCorrectedItems)
          throw new InventoryDomainError("This card was corrected too often to follow.");
        return loadReducedItem(later, followed + 1);
      }
      /**
       * Where the sale's own hold for the named item sits. The card that is held is the one that sold, even if its
       * details were corrected before the hold and the named item has other stock again.
       */
      async function heldItemOf(itemId: string) {
        if (!externalChannelSale) return null;
        const holdId = channelSaleHoldId(externalChannelSale.saleStreamId, itemId);
        const { state } = await holdRepository.load(`inventory.hold-${holdId}`);
        return state.status === "active" && state.accountId === params.accountId ? state.itemId : null;
      }
      const commandFingerprint = offlineSale
        ? inventoryAdjustmentCommandFingerprint({
            accountId: params.accountId,
            itemId: params.itemId,
            quantityDelta: -params.requestedQuantity,
            reason: "Offline sale",
            reasonCode: "sold-offline",
            note: normalizedNote,
            sourceRef: null,
            salePriceAmount: offlineSale.salePriceAmount,
            channel: offlineSale.channel,
            collisionMode: mode,
          })
        : null;
      const claimGeneration = createId("iaj");
      let claimOwned = false;

      if (offlineSale && commandFingerprint) {
        try {
          const existing = await claimInventoryAdjustmentIdempotency<InventoryHoldCollisionPlan>(deps.db, {
            idempotencyKey: offlineSale.idempotencyKey,
            accountId: params.accountId,
            itemId: params.itemId,
            commandFingerprint,
            claimGeneration,
          });
          if (existing) {
            if (existing.command_fingerprint !== commandFingerprint) {
              throw new InventoryOfflineSaleUnconfirmedError(
                "Inventory adjustment idempotency key was reused for different input.",
                { reason: "other-details" },
              );
            }
            const completed = completedOfflineSaleResult(existing, params.requestedQuantity);
            if (completed) {
              return completed;
            }
            if (existing.status === "completed") {
              throw new InventoryDomainError("Inventory offline sale idempotency result is incomplete.");
            }
            const recovered = await recoverOfflineSaleResult(deps, {
              existing,
              idempotencyKey: offlineSale.idempotencyKey,
              commandFingerprint,
              accountId: params.accountId,
              itemId: params.itemId,
              requestedQuantity: params.requestedQuantity,
              salePriceAmount: offlineSale.salePriceAmount,
              channel: offlineSale.channel,
              context,
            });
            if (recovered) {
              return recovered;
            }
            throw new InventoryDomainError("Inventory adjustment idempotency key is already being processed.");
          }
        } catch (error) {
          // Until this submission owns the key, another one may hold it and may have recorded the sale.
          throw offlineSaleUnconfirmed(error);
        }
        claimOwned = true;
      }

      try {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const { itemId, item, events } = await loadReducedItem((await heldItemOf(params.itemId)) ?? params.itemId);
            if (item.state.id !== itemId || item.state.accountId !== params.accountId) {
              throw new InventoryDomainError("Inventory item not found.");
            }
            validateInventoryItemStockHistory({
              events,
              itemId,
              accountId: params.accountId,
              tenantId: context.tenantId,
              version: item.version,
              totalQuantity: item.state.totalQuantity,
            });
            if (externalChannelSale && item.state.storageLocationId !== externalChannelSale.storageLocationId) {
              throw new InventoryDomainError(
                "External channel sale storage location does not match the Inventory item.",
              );
            }
            if (!Number.isInteger(params.requestedQuantity) || params.requestedQuantity <= 0) {
              throw new InventoryDomainError("Inventory reductions require a positive whole-number quantity.");
            }
            if (!externalChannelSale && params.requestedQuantity > item.state.totalQuantity) {
              throw new InventoryDomainError("Inventory quantity cannot fall below zero.");
            }

            const itemHolds = await loadActiveHolds(deps, { accountId: params.accountId, itemId }, context);
            const retainedHeldQuantity = itemHolds.reduce((total, hold) => total + hold.quantity, 0);
            if (!Number.isSafeInteger(retainedHeldQuantity) || retainedHeldQuantity > item.state.totalQuantity)
              throw new InventoryDomainError("Inventory stock history is unavailable; reconciliation is required.");
            // What was held for this very sale is what it takes: the hold ends in the same write.
            const ownHolds = itemHolds.filter(
              (hold) => externalChannelSale && hold.channelSaleId === externalChannelSale.saleStreamId,
            );
            const activeHolds = itemHolds.filter((hold) => !ownHolds.includes(hold));
            if (mode === "honor-offline" && params.reasonCode !== undefined && params.reasonCode !== "sold-offline") {
              throw new InventoryDomainError("Honor offline requires reasonCode sold-offline.");
            }
            const reasonCode = mode === "honor-offline" ? "sold-offline" : params.reasonCode;
            const collision = planInventoryHoldCollision({
              totalQuantity: item.state.totalQuantity,
              requestedQuantity: params.requestedQuantity,
              mode,
              actorRole: params.actorRole ?? null,
              activeHolds,
            });
            const releasedHoldQuantity = collision?.releasedHoldQuantity ?? 0;
            const appliedQuantity = collision?.appliedQuantity ?? params.requestedQuantity;
            const heldQuantity = activeHolds.reduce((total, hold) => total + hold.quantity, 0) - releasedHoldQuantity;
            const itemEvents =
              appliedQuantity === 0
                ? []
                : decideInventoryItem(
                    item.state,
                    externalChannelSale
                      ? {
                          type: "RecordExternalChannelSaleAdjustment",
                          quantity: appliedQuantity,
                          heldQuantity,
                          ...(externalChannelSale.channelSale ? { channelSale: externalChannelSale.channelSale } : {}),
                        }
                      : offlineSale
                        ? {
                            type: "RecordOfflineSale",
                            requestIdempotencyKey: offlineSale.idempotencyKey,
                            quantity: appliedQuantity,
                            heldQuantity,
                            salePriceAmount: offlineSale.salePriceAmount,
                            channel: offlineSale.channel,
                            ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
                            recordedAt: new Date().toISOString(),
                          }
                        : {
                            type: "AdjustInventoryItemQuantity",
                            quantityDelta: -appliedQuantity,
                            heldQuantity,
                            reason: params.reason,
                            ...(reasonCode !== undefined ? { reasonCode } : {}),
                            ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
                          },
                  );

            const appends: AppendToStreamInput[] = [
              ...(itemEvents.length > 0
                ? [
                    {
                      streamId: `inventory.item-${itemId}`,
                      expectedVersion: item.version,
                      events: itemEvents.map((event) => {
                        const encoded = itemCodec.encode(event);
                        return externalChannelSale && event.type === "inventory.item.adjusted"
                          ? { ...encoded, eventId: externalChannelSale.inventoryAdjustmentEventId! }
                          : encoded;
                      }),
                      context,
                    },
                  ]
                : []),
            ];

            if (collision?.mode === "honor-offline") {
              for (const affected of collision.affectedOrders) {
                const hold = await holdRepository.load(`inventory.hold-${affected.holdId}`);
                const reservation = await reservationRepository.load(
                  `inventory.reservation-${affected.reservationRequestId}`,
                );
                const releasedAt = new Date().toISOString();
                const holdEvents = decideInventoryHold(hold.state, {
                  type: "ReleaseInventoryHold",
                  releasedAt,
                  releaseReason: "hold-collision",
                });
                const reservationEvents = decideInventoryReservation(reservation.state, {
                  type: "ReleaseInventoryReservation",
                  releasedAt,
                  releaseReason: "hold-collision",
                });
                appends.push(
                  {
                    streamId: `inventory.hold-${affected.holdId}`,
                    expectedVersion: hold.version,
                    events: holdEvents.map((event) => holdCodec.encode(event)),
                    context,
                  },
                  {
                    streamId: `inventory.reservation-${affected.reservationRequestId}`,
                    expectedVersion: reservation.version,
                    events: reservationEvents.map((event) => reservationCodec.encode(event)),
                    context,
                  },
                );
              }
            }

            // After the stock change, so no reader sees the card free between the two.
            for (const own of ownHolds) {
              const hold = await holdRepository.load(`inventory.hold-${own.holdId}`);
              const holdEvents = decideInventoryHold(hold.state, {
                type: "ReleaseInventoryHold",
                releasedAt: new Date().toISOString(),
                releaseReason: "superseded",
              });
              appends.push({
                streamId: `inventory.hold-${own.holdId}`,
                expectedVersion: hold.version,
                events: holdEvents.map((event) => holdCodec.encode(event)),
                context,
              });
            }

            if (collision) {
              const collisionId = createId("ihc");
              const recordedAt = new Date().toISOString();
              const collisionEvents = decideInventoryHoldCollision(initialInventoryHoldCollisionState, {
                type: "RecordInventoryHoldCollision",
                collisionId,
                accountId: params.accountId,
                itemId,
                storageLocationId: item.state.storageLocationId!,
                reason: params.reason,
                recordedAt,
                totalQuantityBefore: item.state.totalQuantity,
                plan: collision,
              });
              appends.push({
                streamId: `inventory.hold-collision-${collisionId}`,
                expectedVersion: "no_stream",
                events: collisionEvents.map((event) => collisionCodec.encode(event)),
                context,
              });
            }

            if (externalChannelSale) {
              const protectedOrderIds = [
                ...new Set((collision?.affectedOrders ?? []).map((affected) => affected.orderId)),
              ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
              appends.push({
                streamId: externalChannelSale.saleStreamId,
                expectedVersion: "no_stream",
                events: [
                  externalChannelSale.buildTerminalEvent({
                    appliedQuantity,
                    refusedQuantity: collision?.refusedQuantity ?? 0,
                    protectedOrderIds,
                  }),
                ],
                context,
              });
            }

            // A zero-available protect-orders collision still advances the item
            // authority stream so a simultaneous hold placement cannot commit
            // against the snapshot used for this decision.
            if (itemEvents.length === 0) {
              const authorityEvents = decideInventoryItem(item.state, {
                type: "ClaimInventoryStockAuthority",
                authorityRef: collision ? `collision:${itemId}` : `reduction:${itemId}`,
                operation: "stock-reduction",
                quantity: params.requestedQuantity,
              });
              appends.unshift({
                streamId: `inventory.item-${itemId}`,
                expectedVersion: item.version,
                events: authorityEvents.map((event) => itemCodec.encode(event)),
                context,
              });
            }

            const results = await appendToStreams(appends);
            if (deps.mutationChild && collision?.mode === "honor-offline") {
              for (const [index, affected] of collision.affectedOrders.entries()) {
                await deps.mutationChild(
                  `collision-release-${index}`,
                  "hold-release",
                  affected.holdId,
                  {
                    accountId: params.accountId,
                    holdId: affected.holdId,
                    releaseReason: "hold-collision",
                  },
                  context,
                  async () => ({
                    holdId: affected.holdId,
                    version: results
                      .find((entry) => entry.streamId === `inventory.hold-${affected.holdId}`)
                      ?.storedEvents.at(-1)?.streamVersion,
                  }),
                );
              }
            }
            claimOwned = false;
            const stored = results.flatMap((result) => result.storedEvents);
            recordCommittedEvents(stored);
            const itemStored = results.find((result) => result.streamId === `inventory.item-${itemId}`);
            const result: InventoryHoldCollisionResult = {
              itemId,
              version: itemStored?.storedEvents.at(-1)?.streamVersion ?? item.version,
              requestedQuantity: params.requestedQuantity,
              appliedQuantity,
              refusedQuantity: collision?.refusedQuantity ?? 0,
              collision,
            };
            if (offlineSale && commandFingerprint) {
              const completed = await completeInventoryAdjustmentIdempotency(deps.db, {
                idempotencyKey: offlineSale.idempotencyKey,
                commandFingerprint,
                claimGeneration,
                resultItemId: result.itemId,
                resultVersion: result.version,
                resultCollision: result.collision,
              });
              if (!completed) {
                throw new InventoryOfflineSaleUnconfirmedError(
                  "Inventory offline sale idempotency claim was replaced before completion.",
                );
              }
            }
            return result;
          } catch (error) {
            if (attempt < 3 && isConcurrencyConflict(error) && !externalChannelSale) {
              continue;
            }
            throw error;
          }
        }
        throw new InventoryDomainError("Inventory stock changed while resolving the hold collision.");
      } catch (error) {
        if (claimOwned && offlineSale) {
          try {
            await releaseInventoryAdjustmentIdempotency(deps.db, {
              idempotencyKey: offlineSale.idempotencyKey,
              commandFingerprint: commandFingerprint!,
              claimGeneration,
            });
          } catch {
            // The seller needs the error that stopped the sale, not the failure to release its claim.
          }
        }
        throw error;
      }
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "inventory-hold-collision-projection",
        handlers: buildInventoryHoldCollisionProjectionHandlers(deps.db),
      }),
    ],
  };
}

async function loadActiveHolds(
  deps: InventoryRuntimeDeps,
  params: Readonly<{ accountId: string; itemId: string }>,
  context: EventStoreContext,
): Promise<readonly InventoryStockHold[]> {
  const holds = await loadInventoryStockHolds({ ...params, context, db: deps.db, eventStore: deps.eventStore });
  return holds
    .filter((hold) => hold.active)
    .sort(
      (left, right) => left.committedAt.localeCompare(right.committedAt) || left.holdId.localeCompare(right.holdId),
    );
}

function normalizeOfflineSaleReduction(
  value: InventoryOfflineSaleReduction | undefined,
): InventoryOfflineSaleReduction | null {
  if (!value) {
    return null;
  }
  const idempotencyKey = normalizeInventoryIdempotencyKey(value.idempotencyKey);
  if (!idempotencyKey) {
    throw new InventoryDomainError("Offline sales require a nonblank idempotency key.");
  }
  if (!isInventoryOfflineSaleChannel(value.channel)) {
    throw new InventoryDomainError("Offline sales require a supported channel.");
  }
  return {
    idempotencyKey,
    salePriceAmount: value.salePriceAmount === null ? null : normalizeMoneyAmount(value.salePriceAmount),
    channel: value.channel,
  };
}

function completedOfflineSaleResult(
  existing: InventoryAdjustmentIdempotencyRow<InventoryHoldCollisionPlan>,
  requestedQuantity: number,
): InventoryOfflineSaleResult | null {
  if (existing.status !== "completed" || !existing.result_item_id || existing.result_version === null) {
    return null;
  }
  const collision = parseInventoryHoldCollisionPlan(existing.result_collision);
  if (existing.result_collision !== null && !collision) {
    throw new InventoryDomainError("Inventory offline sale idempotency collision result is invalid.");
  }
  return {
    itemId: existing.result_item_id,
    version: Number(existing.result_version),
    requestedQuantity,
    appliedQuantity: collision?.appliedQuantity ?? requestedQuantity,
    refusedQuantity: collision?.refusedQuantity ?? 0,
    collision,
  };
}

async function recoverOfflineSaleResult(
  deps: InventoryRuntimeDeps,
  input: Readonly<{
    existing: InventoryAdjustmentIdempotencyRow<InventoryHoldCollisionPlan>;
    idempotencyKey: string;
    commandFingerprint: string;
    accountId: string;
    itemId: string;
    requestedQuantity: number;
    salePriceAmount: string | null;
    channel: InventoryOfflineSaleChannel;
    context: EventStoreContext;
  }>,
): Promise<InventoryOfflineSaleResult | null> {
  const collisionResult = await deps.db.query<{ payload: unknown }>(
    `SELECT payload
     FROM event_store_events
     WHERE tenant_id = $1
       AND stream_context_name = 'inventory'
       AND event_type = 'inventory.hold-collision-recorded'
       AND payload ->> 'itemId' = $2
       AND (payload ->> 'requestedQuantity')::integer = $3
       AND recorded_at >= $4
     ORDER BY recorded_at ASC, stream_id ASC
     LIMIT 2`,
    [input.context.tenantId, input.itemId, input.requestedQuantity, input.existing.created_at],
  );
  if (collisionResult.rows.length > 1) {
    throw new InventoryDomainError("Inventory offline sale recovery found ambiguous collision evidence.");
  }
  const collision = parseInventoryHoldCollisionPlan(collisionResult.rows[0]?.payload ?? null);
  if (collisionResult.rows.length === 1 && !collision) {
    throw new InventoryDomainError("Inventory offline sale recovery found invalid collision evidence.");
  }
  const appliedQuantity = collision?.appliedQuantity ?? input.requestedQuantity;
  const createdAt = new Date(input.existing.created_at).getTime();
  const itemStreamId = `inventory.item-${input.itemId}`;
  const events = await readCompleteStream(deps.eventStore, { streamId: itemStreamId });
  let committed: (typeof events)[number] | undefined;
  if (appliedQuantity === 0) {
    committed = [...events].reverse().find((event) => {
      if (Number.isFinite(createdAt) && new Date(event.recordedAt).getTime() < createdAt) {
        return false;
      }
      const payload = event.payload as { itemId?: unknown; operation?: unknown; quantity?: unknown };
      return (
        event.eventType === "inventory.item.stock-authority-claimed" &&
        payload.itemId === input.itemId &&
        payload.operation === "stock-reduction" &&
        payload.quantity === input.requestedQuantity &&
        event.forAccountId === input.accountId
      );
    });
  } else {
    if (!Number.isFinite(createdAt)) {
      return null;
    }
    const matchingAdjustedIndexes = events.flatMap((event, index) => {
      const recordedAt = new Date(event.recordedAt).getTime();
      if (event.eventType !== "inventory.item.adjusted" || !Number.isFinite(recordedAt) || recordedAt < createdAt) {
        return [];
      }
      const payload = event.payload as { requestIdempotencyKey?: unknown; csatOutcomeFact?: unknown };
      if (Object.hasOwn(payload, "requestIdempotencyKey")) {
        return payload.requestIdempotencyKey === input.idempotencyKey ? [index] : [];
      }
      const csatOutcomeFact = payload.csatOutcomeFact;
      return csatOutcomeFact &&
        typeof csatOutcomeFact === "object" &&
        !Array.isArray(csatOutcomeFact) &&
        (csatOutcomeFact as { idempotencyKey?: unknown }).idempotencyKey === input.idempotencyKey
        ? [index]
        : [];
    });
    if (matchingAdjustedIndexes.length !== 1) {
      return null;
    }

    const adjusted = events[matchingAdjustedIndexes[0]];
    const offlineSale = events[matchingAdjustedIndexes[0] + 1];
    if (!adjusted) {
      return null;
    }
    const adjustedPayload = adjusted.payload as { itemId?: unknown; quantityDelta?: unknown };
    const offlineSalePayload = offlineSale?.payload as
      | {
          itemId?: unknown;
          quantity?: unknown;
          salePriceAmount?: unknown;
          channel?: unknown;
        }
      | undefined;
    if (
      adjusted.streamId !== itemStreamId ||
      adjusted.forAccountId !== input.accountId ||
      adjustedPayload.itemId !== input.itemId ||
      adjustedPayload.quantityDelta !== -appliedQuantity ||
      !offlineSale ||
      offlineSale.streamId !== itemStreamId ||
      offlineSale.streamVersion !== adjusted.streamVersion + 1 ||
      offlineSale.eventType !== "inventory.item.offline-sale-recorded" ||
      !Number.isFinite(new Date(offlineSale.recordedAt).getTime()) ||
      new Date(offlineSale.recordedAt).getTime() < createdAt ||
      offlineSale.forAccountId !== input.accountId ||
      offlineSalePayload?.itemId !== input.itemId ||
      offlineSalePayload.quantity !== appliedQuantity ||
      (offlineSalePayload.salePriceAmount ?? null) !== input.salePriceAmount ||
      offlineSalePayload.channel !== input.channel
    ) {
      return null;
    }
    committed = offlineSale;
  }
  if (!committed) {
    return null;
  }

  const result: InventoryOfflineSaleResult = {
    itemId: input.itemId,
    version: Number(committed.streamVersion),
    requestedQuantity: input.requestedQuantity,
    appliedQuantity,
    refusedQuantity: collision?.refusedQuantity ?? 0,
    collision,
  };
  const completed = await completeInventoryAdjustmentIdempotency(deps.db, {
    idempotencyKey: input.idempotencyKey,
    commandFingerprint: input.commandFingerprint,
    claimGeneration: input.existing.claim_generation,
    resultItemId: result.itemId,
    resultVersion: result.version,
    resultCollision: result.collision,
  });
  return completed ? result : null;
}

function parseInventoryHoldCollisionPlan(value: unknown): InventoryHoldCollisionPlan | null {
  if (value === null) {
    return null;
  }
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  const plan = candidate as Partial<InventoryHoldCollisionPlan>;
  if (
    (plan.mode !== "protect-orders" && plan.mode !== "honor-offline") ||
    !Number.isInteger(plan.requestedQuantity) ||
    !Number.isInteger(plan.appliedQuantity) ||
    !Number.isInteger(plan.refusedQuantity) ||
    !Number.isInteger(plan.heldQuantity) ||
    !Number.isInteger(plan.availableQuantity) ||
    !Number.isInteger(plan.releasedHoldQuantity) ||
    !Array.isArray(plan.affectedOrders)
  ) {
    return null;
  }
  return {
    mode: plan.mode,
    authorizedByRole: plan.authorizedByRole ?? null,
    requestedQuantity: plan.requestedQuantity,
    appliedQuantity: plan.appliedQuantity,
    refusedQuantity: plan.refusedQuantity,
    heldQuantity: plan.heldQuantity,
    availableQuantity: plan.availableQuantity,
    releasedHoldQuantity: plan.releasedHoldQuantity,
    affectedOrders: plan.affectedOrders,
  } as InventoryHoldCollisionPlan;
}

function isConcurrencyConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}
