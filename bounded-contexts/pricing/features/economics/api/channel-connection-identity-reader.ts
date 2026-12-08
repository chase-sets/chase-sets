import type { ChannelConnectionServices } from "@chase-sets/channels/server";
import type { ChannelConnectionIdentityReader } from "../domain/contracts";

export function createChannelConnectionIdentityReader(
  getConnections: () => Pick<ChannelConnectionServices, "getConnection"> | undefined,
): ChannelConnectionIdentityReader {
  return {
    resolve: async (input) => {
      const connection = await getConnections()?.getConnection(input);
      return connection
        ? {
            connectionId: connection.connectionId,
            providerKey: connection.providerKey,
            environment: connection.environment,
          }
        : null;
    },
  };
}
