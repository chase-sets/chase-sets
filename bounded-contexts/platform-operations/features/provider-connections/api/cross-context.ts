import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProviderConnectionsCrossContextPort, ProviderConnectionsReadSource } from "./contracts";

export function createProviderConnectionsCrossContext(input: {
  catalog: ProviderConnectionsReadSource;
  channelsPool: PgQueryable | undefined;
  createChannelsReadSource: (pool: PgQueryable) => ProviderConnectionsReadSource;
}): ProviderConnectionsCrossContextPort {
  return {
    catalog: input.catalog,
    ...(input.channelsPool ? { channels: input.createChannelsReadSource(input.channelsPool) } : {}),
  };
}
