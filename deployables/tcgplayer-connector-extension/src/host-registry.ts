import type { buildConnectorManifest } from "@chase-sets/channels/client";

export const connectorHostRegistry: Parameters<typeof buildConnectorManifest>[0]["hostRegistry"] = [
  {
    origin: "https://store.tcgplayer.com",
    capture: "https://github.com/chase-sets/chase-sets/issues/7924#issuecomment-5647783852",
  },
  ...["https://sp-api.tcgplayer.com", "https://order-management-api.tcgplayer.com"].map((origin) => ({
    origin,
    optional: "order-history" as const,
    capture: "https://github.com/chase-sets/chase-sets/issues/8607#issuecomment-5999031100",
  })),
];
