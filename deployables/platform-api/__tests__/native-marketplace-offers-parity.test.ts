import { limits } from "./native-parity/marketplace-offer-limits";
import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-offer-writes");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What becomes of offers, on databases of their own. */
describeParity(
  "the native host stores what buyers and sellers do with offers",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller on every route": async () => (await writes()).offerCallers,
    "offers that are refused": async () => (await writes()).submitRefusals,
    "offers that are made": async () => (await writes()).submissions,
    "prices that change": async () => (await writes()).prices,
    "offers that are paused, resumed and withdrawn": async () => (await writes()).lifecycles,
    "whether offers can be paused at all": async () => (await writes()).admissions,
    "matches that are declined": async () => (await writes()).declines,
    "buyers who may not make one now": async () => (await writes()).unable,
    "offers nobody can read": async () => (await writes()).offersDamaged,
    "changes behind another": async () => (await writes()).offersHeldUp,
    "changes that broke off": async () => (await writes()).offersBroken,
    "what became of them": async () =>
      (await attempts()).became(["offer.submit", "offer.update-price", "offer.decline"]),
    "everything stored": async () => (await writes()).offersStored,
    "many at once": async () => (await writes()).offerRaces,
    "more than may be sent": async () => (await writes()).offersLimited,
  },
  limits,
);
