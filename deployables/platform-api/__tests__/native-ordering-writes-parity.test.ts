import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/ordering-writes");
const policies = () => import("./native-parity/ordering-policy-writes");

describeParity(
  "the native host changes what Ordering stores",
  async () => (await import("./native-parity/ordering-subject")).orderingWrites,
  {
    "the orders of a checkout": async () => (await writes()).checkouts,
    "every caller on every change": async () => (await writes()).writers,
    "orders that are cancelled, and those that cannot be": async () => (await writes()).cancelled,
    "what the other host cancelled": async () => (await writes()).again,
    "orders nobody writes, and too many reservations": async () => (await writes()).odd,
    "cancellations that somebody holds up": async () => (await writes()).heldUp,
    "hosts that die": async () => (await writes()).failures,
    "many at once": async () => (await writes()).races,
    "policies that cannot be": async () => (await policies()).refusals,
    "the life of a policy": async () => (await policies()).life,
    "a policy that is tried": async () => (await policies()).previews,
    "policies, sizes and times": async () => (await policies()).limits,
    "a policy that is read back": async () => (await policies()).readBack,
    "one policy after another": async () => (await policies()).activations,
    "policies at once, and hosts that die": async () => (await policies()).crowds,
    "everything stored": async () => (await writes()).stored,
  },
);
