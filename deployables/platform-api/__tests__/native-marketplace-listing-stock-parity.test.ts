import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-listing-stock");
const attempts = () => import("./native-parity/marketplace-attempts");

/** How many units a seller offers and what goes on sale, on databases of their own. */
describeParity(
  "the native host stores what a seller puts on sale",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).stockCallers,
    "changes that are refused": async () => (await writes()).stockRefusals,
    "how many are offered": async () => (await writes()).quantitiesSet,
    "more of what sold": async () => (await writes()).soldAndMore,
    "listings that go on sale": async () => (await writes()).putOnSale,
    "items that may sell elsewhere": async () => (await writes()).stockElsewhere,
    "cards Catalog has more to say of": async () => (await writes()).stockUntold,
    "names a form prepared": async () => (await writes()).stockPrepared,
    "requests that rest on a listing": async () => (await writes()).stockDecidedOn,
    "changes that broke off": async () => (await writes()).stockBroken,
    "changes without an answer": async () => (await writes()).stockUnanswered,
    "what became of them": async () => (await attempts()).became(["listing.publish", "listing.update-quantity"]),
    "everything stored": async () => (await writes()).stockStored,
    "changes behind another": async () => (await writes()).stockHeldUp,
    "many at once": async () => (await writes()).stockRaces,
  },
);
