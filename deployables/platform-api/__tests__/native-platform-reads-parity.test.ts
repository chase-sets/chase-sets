import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/platform-reads");

describeParity(
  "the native host answers what operators read of more than one context",
  async () => (await import("./native-parity/platform-reads-subject")).platformReads,
  {
    "what was sold and not charged": async () => (await reads()).insights,
    "every caller": async () => (await reads()).callers,
    "what a reference is of": async () => (await reads()).references,
    "what waits for an operator": async () => (await reads()).attention,
    "what cannot be read": async () => (await reads()).unread,
    "fees that are none": async () => (await reads()).terms,
    "reads after a write": async () => (await reads()).readAfterWrite,
    "nothing at all": async () => (await reads()).empty,
  },
);
