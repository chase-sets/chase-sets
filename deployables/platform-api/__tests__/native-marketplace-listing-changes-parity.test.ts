import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-listing-changes");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What a seller changes of one listing, on databases of their own. */
describeParity(
  "the native host stores what a seller changes of a listing",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).listingCallers,
    "changes that are refused": async () => (await writes()).listingRefusals,
    "prices from first to last": async () => (await writes()).pricesChanged,
    "how many a buyer can have": async () => (await writes()).limitsChanged,
    "numbers of certificates": async () => (await writes()).numbersGiven,
    "on sale and off it": async () => (await writes()).offSale,
    "names a form prepared": async () => (await writes()).listingsPrepared,
    "requests that rest on a listing": async () => (await writes()).listingsDecidedOn,
    "listings nobody can read": async () => (await writes()).listingsDamaged,
    "changes behind another": async () => (await writes()).listingsHeldUp,
    "changes that broke off": async () => (await writes()).listingsBroken,
    "what became of them": async () =>
      (await attempts()).became([
        "listing.update-price",
        "listing.update-purchase-limits",
        "listing.set-certification-number",
        "listing.pause",
        "listing.withdraw",
      ]),
    "everything stored": async () => (await writes()).listingsStored,
    "many at once": async () => (await writes()).listingRaces,
  },
);
