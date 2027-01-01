import { describeParity } from "./native-parity/spec";

const desk = () => import("./native-parity/seller-desk");

describeParity(
  "the native host tells what waits for a seller",
  async () => (await import("./native-parity/seller-desk-subject")).sellerDesk,
  {
    "every caller": async () => (await desk()).callers,
    "what every context has": async () => (await desk()).told,
    "orders of other channels": async () => (await desk()).channelOrders,
    "a halt of automatic prices": async () => (await desk()).halted,
    "a read after a write": async () => (await desk()).readAfter,
    "sources that cannot be read": async () => (await desk()).unread,
    "what only the TypeScript API can count": async () => (await desk()).relayed,
    "everything stored": async () => (await desk()).stored,
  },
  { TZ: "UTC" },
);
