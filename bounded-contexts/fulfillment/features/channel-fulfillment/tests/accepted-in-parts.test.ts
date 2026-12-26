import { describe, expect, it, vi } from "vitest";
import { createTransientProjectionError, isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { channelFulfillmentRecordId } from "../domain/record";
import { accepted, acceptedInParts, largeObservation, ports } from "./fixtures";

const statusType = "channels.order-fulfillment-observation.status-changed";
const createdType = "fulfillment.channel-fulfillment-record.created";

function setup() {
  const { eventStore: store } = createInMemoryEventStore();
  const resolvers = ports();
  const handlers = buildChannelObservationHandlers(store, store.appendToStream, resolvers);
  /** Applies the last event of a source stream, which the host lets the handler read back. */
  const apply = (stream: readonly TransportEvent[]) =>
    handlers[stream.at(-1)!.type]!(stream.at(-1)!, { readSourceStreamHistory: async () => stream });
  /** Applies a source stream one event at a time, as a subscription does. */
  const deliver = async (stream: readonly TransportEvent[]) => {
    for (let end = 1; end <= stream.length; end += 1) await apply(stream.slice(0, end));
  };
  return { store, resolvers, handlers, apply, deliver };
}
const status = (completed: TransportEvent, value: "active" | "cancelled") => {
  const { accountId, connectionId, providerKey, externalOrderReference } = accepted;
  return buildTransportEvent(
    statusType,
    { accountId, connectionId, providerKey, externalOrderReference, status: value },
    {
      streamId: completed.streamId,
      streamVersion: completed.streamVersion + 1,
      tenantId: completed.tenantId,
      audit: completed.audit,
    },
  );
};

describe("accepted channel orders in parts", () => {
  it.each([162, 500])("creates one complete record of %i lines, and only from the completing event", async (count) => {
    const { store, resolvers, apply, deliver } = setup();
    const order = largeObservation(count);
    const { parts, completed } = acceptedInParts(order);
    expect(parts.length).toBeGreaterThan(1);
    await deliver(parts);
    expect(await store.readAll()).toEqual([]);
    expect(resolvers.postagePolicyResolver).not.toHaveBeenCalled();
    await apply([...parts, completed]);
    const events = await store.readAll();
    expect(readChannelRecordSnapshot(events)).toMatchObject({
      lines: order.lines,
      shipTo: order.shipTo,
      productAmount: order.productAmount,
    });
    await deliver([...parts, completed]);
    expect(await store.readAll()).toEqual(events);
    expect(resolvers.postagePolicyResolver).toHaveBeenCalledOnce();
  });

  it("makes the same record as the whole order would, whatever the slices cut through", async () => {
    const order = largeObservation(3);
    const whole = setup();
    await whole.apply([
      buildTransportEvent("channels.order-fulfillment-observation.accepted", order, {
        tenantId: "tnt_1",
        audit: { performedByUserId: "usr_worker", forAccountId: order.accountId },
      }),
    ]);
    const sliced = setup();
    const { parts, completed } = acceptedInParts(order, 100);
    await sliced.deliver([...parts, completed]);
    const payloads = async ({ store }: ReturnType<typeof setup>) =>
      (await store.readAll()).map(({ eventType, streamId, payload }) => ({ eventType, streamId, payload }));
    expect(await payloads(sliced)).toEqual(await payloads(whole));
  });

  it("applies a later status once the order is complete, and waits when only the status arrives", async () => {
    const { store, apply, deliver } = setup();
    const { parts, completed } = acceptedInParts(largeObservation(500));
    const cancelled = [...parts, completed, status(completed, "cancelled")];
    await expect(apply(cancelled)).rejects.toSatisfy(isTransientProjectionError);
    expect(await store.readAll()).toEqual([]);
    await deliver(cancelled);
    await deliver(cancelled);
    const types = (await store.readAll()).map((event) => event.eventType);
    expect(types.filter((type) => type === createdType)).toHaveLength(1);
    expect(types.at(-1)).toBe("fulfillment.channel-fulfillment-record.cancelled");
  });

  it("does not cancel a good order when a consumer that knows only whole orders meets the completing event", async () => {
    const { store, handlers, deliver } = setup();
    const { parts, completed } = acceptedInParts(largeObservation(500));
    // The status handler is the rule that consumer applied to an acceptance too, with no parts read back.
    const wholeOrdersOnly = () => handlers[statusType]!({ ...completed, type: statusType });
    await expect(wholeOrdersOnly()).rejects.toSatisfy(isTransientProjectionError);
    expect(await store.readAll()).toEqual([]);
    await deliver([...parts, completed]);
    const created = await store.readAll();
    await wholeOrdersOnly();
    expect(await store.readAll()).toEqual(created);
  });

  const { parts, completed } = acceptedInParts(largeObservation(500));
  const other = acceptedInParts({ ...largeObservation(500), externalOrderReference: "other-order" });
  const edited = (event: TransportEvent, data: Readonly<Record<string, unknown>>): TransportEvent => ({
    ...event,
    data: { ...event.data, ...data } as TransportEvent["data"],
  });
  it.each<readonly [string, readonly TransportEvent[]]>([
    ["no parts", [completed]],
    ["its first part missing", [...parts.slice(1), completed]],
    ["a middle part missing", [parts[0]!, ...parts.slice(2), completed]],
    ["its last part missing", [...parts.slice(0, -1), completed]],
    ["a part twice", [parts[0]!, parts[0]!, ...parts.slice(2), completed]],
    ["its parts out of order", [parts[1]!, parts[0]!, ...parts.slice(2), completed]],
    ["a part of another order", [other.parts[0]!, ...parts.slice(1), completed]],
    ["a part for another seller", [edited(parts[0]!, { accountId: "acc_other" }), ...parts.slice(1), completed]],
    ["a changed part", [edited(parts[0]!, { bytes: parts[1]!.data.bytes }), ...parts.slice(1), completed]],
    ["a part without bytes", [edited(parts[0]!, { bytes: null }), ...parts.slice(1), completed]],
    ["another digest", [...parts, edited(completed, { orderSha256: "0".repeat(64) })]],
    ["fewer parts than it was cut into", [...parts, edited(completed, { partCount: parts.length - 1 })]],
    ["another status than its order", [...parts, edited(completed, { status: "cancelled" })]],
    ["no status", [...parts, edited(completed, { status: undefined })]],
    ["an impossible part count", [...parts, edited(completed, { partCount: 0 })]],
    ["an event that is not a part", [...parts.slice(0, -1), { ...parts.at(-1)!, type: statusType }, completed]],
    [
      "parts naming another order",
      [
        ...other.parts.map(
          (part, index) =>
            ({
              ...part,
              streamId: completed.streamId,
              data: {
                ...part.data,
                externalOrderReference: completed.data.externalOrderReference,
              },
              id: parts[index]!.id,
            }) as TransportEvent,
        ),
        edited(completed, { orderSha256: other.completed.data.orderSha256 }),
      ],
    ],
  ])("makes no record from an acceptance with %s", async (_, stream) => {
    const { store, resolvers, apply } = setup();
    const failure = await apply(stream).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    // Waiting cannot repair a committed stream, so its order is held for an operator, not retried.
    expect(isTransientProjectionError(failure)).toBe(false);
    expect(String(failure)).not.toMatch(/Synthetic Recipient|雪/);
    expect(await store.readAll()).toEqual([]);
    expect(resolvers.postagePolicyResolver).not.toHaveBeenCalled();
  });

  it("retries a stream it could not read and never answers without reading it", async () => {
    const { store, handlers, apply } = setup();
    const readSourceStreamHistory = vi.fn(async () => {
      throw createTransientProjectionError("Source history unavailable.");
    });
    const handler = handlers[completed.type]!;
    await expect(handler(completed, { readSourceStreamHistory })).rejects.toSatisfy(isTransientProjectionError);
    await expect(handler(completed)).rejects.toThrow("source stream's history");
    expect(await store.readAll()).toEqual([]);
    await apply([...parts, completed]);
    expect((await store.readAll()).at(-1)?.payload).toMatchObject({
      channelFulfillmentRecordId: channelFulfillmentRecordId(accepted),
    });
  });

  it("quarantines a record whose order comes back with other lines", async () => {
    const { store, deliver, resolvers } = setup();
    await deliver([...parts, completed]);
    const changed = acceptedInParts(largeObservation(499));
    await deliver([...changed.parts, changed.completed]);
    expect((await store.readAll()).at(-1)?.eventType).toBe("fulfillment.channel-fulfillment-record.quarantined");
    expect(resolvers.postagePolicyResolver).toHaveBeenCalledOnce();
  });
});
