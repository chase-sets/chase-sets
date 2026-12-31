import { describeParity } from "./native-parity/spec";

const reports = () => import("./native-parity/fulfillment-webhook");

describeParity(
  "the native host takes in what the carrier reports",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentHears,
  {
    "reports nobody can prove": async () => (await reports()).unproven,
    "what a report may be": async () => (await reports()).shapes,
    "scans of a shipment": async () => (await reports()).scans,
    "refunds of a label": async () => (await reports()).refunds,
    "scans of a return": async () => (await reports()).returned,
    "reports that contradict what is stored": async () => (await reports()).contradicted,
    "a host without the secret": async () => (await reports()).withoutSecret,
    "a database that fails": async () => (await reports()).failing,
    "everything stored": async () => (await reports()).stored,
    "hosts that die": async () => (await reports()).cut,
    "many at once": async () => (await reports()).atOnce,
  },
);
