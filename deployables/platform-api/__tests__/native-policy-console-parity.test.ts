import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/policy-console");
const setting = () => import("./native-parity/policy-console-setting");

describeParity(
  "the native host tells of the policies of every context and sets them",
  async () => (await import("./native-parity/policy-console-subject")).policyConsole,
  {
    "every caller on every route": async () => (await reads()).callers,
    "reads after a write": async () => (await reads()).readAfterWrite,
    "policies nobody has set": async () => (await reads()).unset,
    "policies that are set": async () => (await reads()).stored,
    "policies the TypeScript API sets": async () => (await reads()).revised,
    "every caller who sets a policy": async () => (await setting()).setters,
    "values no policy can have": async () => (await setting()).refusals,
    "policies set by either host": async () => (await setting()).setting,
    "everything stored": async () => (await setting()).alike,
    "hosts that die and many who set at once": async () => (await setting()).troubled,
    "policies many set for the first time at once": async () => (await setting()).first,
    "a context that cannot be read": async () => (await reads()).unreadable,
    "many at once": async () => (await reads()).together,
  },
);
