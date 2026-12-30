import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-listing-photos");

/** What a seller says of a listing's photos without sending one, on databases of their own. */
describeParity(
  "the native host stores what a seller says of a listing's photos",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).photoCallers,
    "what cannot be said": async () => (await writes()).photoRefusals,
    "what is said, and in which order": async () => (await writes()).photosSaid,
    "listings nobody can read": async () => (await writes()).photosDamaged,
    "changes behind another": async () => (await writes()).photosHeldUp,
    "changes that broke off": async () => (await writes()).photosBroken,
    "everything stored": async () => (await writes()).photosStored,
    "many at once": async () => (await writes()).photoRaces,
  },
);
