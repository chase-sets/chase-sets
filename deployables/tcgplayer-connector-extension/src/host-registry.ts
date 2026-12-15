import type { buildConnectorManifest } from "@chase-sets/channels/client";

export const connectorHostRegistry: Parameters<typeof buildConnectorManifest>[0]["hostRegistry"] = [
  {
    origin: "https://store.tcgplayer.com",
    capture: "https://github.com/chase-sets/chase-sets/issues/7924#issuecomment-5647783852",
  },
  ...(
    [
      { origin: "https://sp-api.tcgplayer.com", endpoint: "seller" },
      { origin: "https://order-management-api.tcgplayer.com", endpoint: "orders" },
    ] as const
  ).map(({ origin, endpoint }) => ({
    origin,
    endpoint,
    optional: "order-history" as const,
    capture: "https://github.com/chase-sets/chase-sets/issues/8607#issuecomment-5999031100",
  })),
];
