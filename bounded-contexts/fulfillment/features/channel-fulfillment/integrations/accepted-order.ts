import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ProjectorHandlerContext } from "@chase-sets/event-core/projector";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentIdentity,
  ChannelsEventPayloads,
} from "@chase-sets/event-core/public-event-payloads";
import type { TypedTransportEvent } from "@chase-sets/event-core/transport";

const partType = "channels.order-fulfillment-observation.accepted-part";
type Acceptance = ChannelsEventPayloads["channels.order-fulfillment-observation.accepted"];

function identity(data: Readonly<Record<keyof ChannelOrderFulfillmentIdentity, unknown>>) {
  const { accountId, connectionId, providerKey, externalOrderReference } = data;
  return { accountId, connectionId, providerKey, externalOrderReference };
}

/**
 * The whole order an acceptance reports. An order too large for one event is rebuilt from the parts
 * appended directly before it. Anything but exactly those parts throws, so no record is made from an
 * incomplete order; a read that may succeed later keeps the host's own transient error.
 */
export async function readAcceptedOrder(
  event: TypedTransportEvent<Acceptance>,
  context?: ProjectorHandlerContext,
): Promise<ChannelOrderFulfillmentAcceptedPayload> {
  const { data } = event;
  if (!("partCount" in data)) return data;
  if (!context?.readSourceStreamHistory) throw new Error("An order in parts needs its source stream's history.");
  const history = await context.readSourceStreamHistory();
  const { partCount, orderSha256 } = data;
  const parts = Number.isSafeInteger(partCount) && partCount > 0 ? history.slice(-1 - partCount, -1) : [];
  const complete =
    history.at(-1)?.id === event.id &&
    parts.length === partCount &&
    parts.every(
      (part, index) =>
        part.type === partType &&
        part.streamId === event.streamId &&
        part.streamVersion === event.streamVersion - partCount + index &&
        part.tenantId === event.tenantId &&
        part.audit.forAccountId === event.audit.forAccountId &&
        part.data.partIndex === index &&
        typeof part.data.bytes === "string" &&
        isDeepStrictEqual(identity(part.data as ChannelOrderFulfillmentIdentity), identity(data)),
    );
  const bytes = Buffer.concat(complete ? parts.map((part) => Buffer.from(part.data.bytes as string, "base64")) : []);
  if (!complete || createHash("sha256").update(bytes).digest("hex") !== orderSha256)
    throw new Error(`The parts of the accepted order on '${event.streamId}' are not complete.`);
  const order = JSON.parse(bytes.toString("utf8")) as ChannelOrderFulfillmentAcceptedPayload;
  if (order.status !== data.status || !isDeepStrictEqual(identity(order), identity(data)))
    throw new Error(`The parts of the accepted order on '${event.streamId}' are of another order.`);
  return order;
}
