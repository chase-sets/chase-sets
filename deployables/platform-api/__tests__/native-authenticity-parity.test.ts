import { describeParity } from "./native-parity/spec";

const cases = () => import("./native-parity/authenticity-cases");

describeParity(
  "the native host refuses whoever asks for a case of Authenticity",
  async () => (await import("./native-parity/authenticity-subject")).authenticity,
  {
    "every caller": async () => (await cases()).callers,
    "whatever is sent": async () => (await cases()).bodies,
    "everything stored": async () => (await cases()).stored,
  },
);
