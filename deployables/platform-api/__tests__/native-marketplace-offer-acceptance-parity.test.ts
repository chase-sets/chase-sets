import { limits } from "./native-parity/marketplace-offer-limits";
import { describeParity } from "./native-parity/spec";

const accepts = () => import("./native-parity/marketplace-offer-accepts");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What sellers accept, on databases of their own. */
describeParity(
  "the native host accepts the same offers",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller on every route": async () => (await accepts()).acceptCallers,
    "acceptances that are refused": async () => (await accepts()).acceptRefusals,
    "sellers and buyers who are away, and listings without photos": async () => (await accepts()).acceptUnable,
    "items that may sell elsewhere": async () => (await accepts()).acceptElsewhere,
    "offers that are accepted": async () => (await accepts()).accepts,
    "offers that follow a policy": async () => (await accepts()).acceptManaged,
    "what Ordering has room for": async () => (await accepts()).acceptPlaces,
    "acceptances nobody can read": async () => (await accepts()).acceptDamaged,
    "acceptances behind another change": async () => (await accepts()).acceptHeldUp,
    "acceptances that broke off": async () => (await accepts()).acceptBroken,
    "what became of them": async () => (await attempts()).became(["offer.accept"]),
    "everything stored": async () => (await accepts()).acceptStored,
    "many at once": async () => (await accepts()).acceptRaces,
    "more than may be sent": async () => (await accepts()).acceptLimited,
  },
  limits,
);
