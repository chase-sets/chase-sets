import { describeParity } from "./native-parity/spec";

const shipTo = () => import("./native-parity/fulfillment-ship-to");

describeParity(
  "the native host shows and corrects where a channel's order ships",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentPostage,
  {
    "where an order ships": async () => (await shipTo()).shown,
    "an address that was corrected": async () => (await shipTo()).standing,
    "addresses that are corrected": async () => (await shipTo()).corrected,
    "what a request may say": async () => (await shipTo()).asked,
    "what cannot be read": async () => (await shipTo()).unread,
    "a host without an account": async () => (await shipTo()).withoutAccount,
    "hosts that die": async () => (await shipTo()).cut,
    "many at once": async () => (await shipTo()).crowds,
    "everything stored": async () => (await shipTo()).stored,
  },
);
