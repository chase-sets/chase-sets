import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/policy-console");

describeParity(
  "the native host tells of the policies of every context",
  async () => (await import("./native-parity/policy-console-subject")).policyConsole,
  {
    "every caller on every route": async () => (await reads()).callers,
    "reads after a write": async () => (await reads()).readAfterWrite,
    "policies nobody has set": async () => (await reads()).unset,
    "policies that are set": async () => (await reads()).stored,
    "policies the TypeScript API sets": async () => (await reads()).revised,
    "a context that cannot be read": async () => (await reads()).unreadable,
    "many at once": async () => (await reads()).together,
  },
);
