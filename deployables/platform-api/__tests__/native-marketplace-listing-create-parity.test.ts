import { describeParity } from "./native-parity/spec";

const creations = () => import("./native-parity/marketplace-listing-create");
const forms = () => import("./native-parity/marketplace-pictured-listings");
const attempts = () => import("./native-parity/marketplace-attempts");

/** New listings of what a seller has in stock, on databases of their own. */
describeParity(
  "the native host stores the listings a seller makes",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await creations()).createCallers,
    "listings that are refused": async () => (await creations()).createRefusals,
    "listings of what there is": async () => (await creations()).listingsMade,
    "a listing at an id of its own": async () => (await creations()).listingsNamed,
    "cards in slabs": async () => (await creations()).slabsListed,
    "what a page showed": async () => (await creations()).shownItems,
    "what no page can show": async () => (await creations()).shownRefusals,
    "names a form prepared": async () => (await creations()).createPrepared,
    "listings sent as a form": async () => (await forms()).formsSent,
    "requests that rest on a listing": async () => (await creations()).createDecidedOn,
    "listings that broke off": async () => (await creations()).createBroken,
    "listings behind another": async () => (await creations()).createHeldUp,
    "what became of them": async () => (await attempts()).became(["listing.create"]),
    "everything stored": async () => (await creations()).createStored,
    "many at once": async () => (await creations()).createRaces,
  },
);
