import { describeParity } from "./native-parity/spec";

const previews = () => import("./native-parity/fulfillment-previews");

describeParity(
  "the native host reviews labels that a wallet pays for",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentLive,
  {
    "what a wallet pays for": async () => (await previews()).paid,
    "everything stored": async () => (await previews()).stored,
  },
  { TZ: "UTC" },
);
