import { isDeepStrictEqual } from "node:util";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createTransientProjectionError, defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatusChangedPayload,
  ChannelsEventPayloads,
  FulfillmentEventPayloads,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventRecordToStore, StoredEvent } from "@chase-sets/event-core/storage";
import { readAcceptedOrder } from "./accepted-order";
import { creationEvents, readChannelRecordSnapshot } from "./snapshot";
import type { TypedTransportEvent } from "@chase-sets/event-core/transport";
import type { ChannelPackagePlanPorts } from "../api/package-plan-ports";
import {
  channelFulfillmentRecordId,
  channelPlanLines,
  createChannelRecord,
  statusDecision,
  type ChannelRecordState,
} from "../domain/record";

type Observation = ChannelOrderFulfillmentAcceptedPayload | ChannelOrderFulfillmentStatusChangedPayload;
const prefix = "fulfillment.channel-fulfillment-record";

async function plan(data: ChannelOrderFulfillmentAcceptedPayload, ports: Partial<ChannelPackagePlanPorts>) {
  const { postagePolicyResolver, productMeasureResolver, storageLocationShipFromResolver } = ports;
  if (!postagePolicyResolver || !productMeasureResolver || !storageLocationShipFromResolver)
    throw createTransientProjectionError("Channel package plan resolvers unavailable.");
  const productIds = [...new Set(data.lines.flatMap((line) => line.productId ?? []))];
  const locations = new Set(data.lines.map((line) => line.storageLocationId));
  try {
    const [policy, rows] = await Promise.all([postagePolicyResolver(), productMeasureResolver(productIds)]);
    const measures = new Map(rows.map((row) => [row.product_id, row.measure_snapshot]));
    const origins = [];
    for (const storageLocationId of locations) {
      const location = await storageLocationShipFromResolver(storageLocationId, data.accountId);
      origins.push({ storageLocationId, shipFrom: location?.ship_from_address ?? null });
    }
    return createChannelRecord(data, policy, channelPlanLines(data.lines, measures), origins);
  } catch {
    throw createTransientProjectionError("Channel package plan lookup failed.");
  }
}

/**
 * Plans an order's package exactly as an accepted order's record is planned, or null when the
 * resolvers are missing or cannot answer. Postage uses it to plan a package that combines orders.
 */
export async function planChannelRecord(
  data: ChannelOrderFulfillmentAcceptedPayload,
  ports: Partial<ChannelPackagePlanPorts>,
) {
  return plan(data, ports).catch(() => null);
}

function recordState(history: readonly StoredEvent[], initialStatus: unknown): ChannelRecordState {
  if (initialStatus === "cancelled" || initialStatus === "refunded") return "cancelled";
  let state: ChannelRecordState = "awaiting-packing";
  for (const event of history) {
    if (state === "delivered" || state === "cancelled") break;
    switch (event.eventType) {
      case `${prefix}.cancelled`:
        state = "cancelled";
        break;
      case `${prefix}.label-attached`:
        state = "label-attached";
        break;
      case `${prefix}.dispatched`:
        state = "dispatched";
        break;
      case `${prefix}.delivered`:
        state = "delivered";
        break;
    }
  }
  return state;
}

export function buildChannelObservationHandlers(
  store: Pick<EventStore, "readStream">,
  append: EventStore["appendToStream"],
  ports: Partial<ChannelPackagePlanPorts> = {},
) {
  async function observe(event: TypedTransportEvent<Observation>) {
    const { data, tenantId, audit } = event;
    const recordId = channelFulfillmentRecordId(data);
    const streamId = `${prefix}-${recordId}`;
    const history = await readCompleteStream(store, { streamId }).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "infrastructure_failure")
        throw createTransientProjectionError("Unable to read channel record.");
      throw error;
    });
    if (history.some((entry) => entry.eventType === `${prefix}.quarantined`)) return;
    const first = history[0];
    const created = readChannelRecordSnapshot(history);
    async function commit(events: readonly EventRecordToStore[]) {
      try {
        await append({
          streamId,
          expectedVersion: history.at(-1)?.streamVersion ?? "no_stream",
          events,
          wakeSourceContextName: "fulfillment",
          context: {
            tenantId: first?.tenantId ?? tenantId,
            audit: { ...audit, forAccountId: first?.forAccountId ?? audit.forAccountId },
          },
        });
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "concurrency_conflict" || error.code === "infrastructure_failure")
        )
          throw createTransientProjectionError("Retry channel record against committed history.");
        throw error;
      }
    }
    if (
      audit.forAccountId !== data.accountId ||
      (first &&
        (first.tenantId !== tenantId ||
          created?.sellerAccountId !== data.accountId ||
          created.channelFulfillmentRecordId !== recordId ||
          created.connectionId !== data.connectionId ||
          created.providerKey !== data.providerKey ||
          created.externalOrderReference !== data.externalOrderReference ||
          ("lines" in data && !isDeepStrictEqual(created.lines, data.lines)))) ||
      ("lines" in data && data.lines.some((line) => line.saleKey.providerKey !== data.providerKey))
    ) {
      return commit([
        {
          eventType: "fulfillment.channel-fulfillment-record.quarantined",
          payload: {
            channelFulfillmentRecordId: recordId,
            quarantinedAt: event.timing.recordedAt,
            reason: "projection-identity-mismatch",
          } satisfies FulfillmentEventPayloads["fulfillment.channel-fulfillment-record.quarantined"],
        },
      ]);
    }
    if (!first) {
      if (!("lines" in data)) throw createTransientProjectionError("Channel record acceptance has not committed.");
      return commit(creationEvents(await plan(data, ports)));
    }
    if (data.status === "active") return;
    const decision = statusDecision(recordState(history, created?.status), data.status);
    if (
      !decision ||
      history.some(
        (entry) => entry.eventType === `${prefix}.${decision}` && entry.payload.providerStatus === data.status,
      )
    )
      return;
    await commit([
      {
        eventType: `${prefix}.${decision}`,
        payload: {
          channelFulfillmentRecordId: recordId,
          sellerAccountId: data.accountId,
          providerStatus: data.status,
          changedAt: event.timing.recordedAt,
        } satisfies FulfillmentEventPayloads["fulfillment.channel-fulfillment-record.cancelled"],
      },
    ]);
  }
  return defineProjectorHandlers<ChannelsEventPayloads>({
    "channels.order-fulfillment-observation.accepted": async (event, context) =>
      observe({ ...event, data: await readAcceptedOrder(event, context) }),
    // Subscribed so the acceptance that completes the order can read its parts back.
    "channels.order-fulfillment-observation.accepted-part": async () => {},
    "channels.order-fulfillment-observation.status-changed": observe,
  });
}
