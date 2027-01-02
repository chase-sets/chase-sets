import { describeParity } from "./native-parity/spec";

const sellers = () => import("./native-parity/ebay-sellers");
const listedSlabs = () => import("./native-parity/ebay-listed-slabs");
const matched = () => import("./native-parity/ebay-listing-matches");
const setups = () => import("./native-parity/ebay-setups");
const signing = () => import("./native-parity/ebay-signing-in");

describeParity(
  "the native host answers what sellers do with their eBay connection",
  async () => (await import("./native-parity/ebay-sellers-subject")).ebaySellers,
  {
    "who may ask": async () => (await sellers()).callers,
    "what a seller is asked to allow": async () => (await sellers()).consents,
    "sign-ins that were not finished": async () => (await sellers()).declines,
    "how a connection stands": async () => (await sellers()).connections,
    "answers about orders": async () => (await sellers()).answers,
    "custom labels": async () => (await sellers()).labels,
    "a list to confirm": async () => (await sellers()).lists,
    "cards that may be gone": async () => (await import("./native-parity/ebay-missing-cards")).cardsThatMayBeGone,
    "what eBay does not have yet": async () => (await import("./native-parity/ebay-new-listings")).newListings,
    "more than are told at once": async () => (await import("./native-parity/ebay-new-listings")).manyNewListings,
    "what cannot be read or kept": async () => (await import("./native-parity/ebay-new-listings")).failingNewListings,
    "cards at eBay that become stock": async () => (await listedSlabs()).listingStock,
    "stock that cannot be kept": async () => (await listedSlabs()).failingStock,
    "photos at eBay for drafts here": async () => (await listedSlabs()).listingPhotos,
    "which listing is which": async () => (await matched()).listingMatches,
    "a check that cannot be kept": async () => (await matched()).failingMatches,
    "what a seller has at eBay to list with": async () => (await setups()).shownSetups,
    "what eBay says badly": async () => (await setups()).unreadLists,
    "choices that are none": async () => (await setups()).refusedSetups,
    "what a seller chooses": async () => (await setups()).chosenSetups,
    "places that eBay is told of": async () => (await setups()).madeLocations,
    "a choice that cannot be kept": async () => (await setups()).failingSetups,
    "where a seller signs in": async () => (await signing()).startedSignIns,
    "who comes back from eBay": async () => (await signing()).signedIn,
    "who is not let in": async () => (await signing()).refusedSignIns,
    "what eBay gives that is none": async () => (await signing()).unreadGrants,
    "a sign-in that cannot be kept": async () => (await signing()).failingSignIns,
    "sign-ins at once": async () => (await signing()).signInsAtOnce,
    "failures that are ours": async () => (await sellers()).ours,
    "a host that dies": async () => (await sellers()).struck,
    "a read after a write": async () => (await sellers()).readAfter,
    "settings that are missing": async () => (await sellers()).settings,
    "settings for stock and photos": async () => (await listedSlabs()).listedSlabSettings,
    "settings for signing in": async () => (await signing()).signInSettings,
    "what is to be listed": async () => (await import("./native-parity/ebay-new-listings")).storedNewListings,
    "what became stock": async () => (await listedSlabs()).storedSlabs,
    "which checks are to be made": async () => (await matched()).storedMatches,
    "what was chosen": async () => (await setups()).storedSetups,
    "who signed in": async () => (await signing()).storedSignIns,
    "everything stored": async () => (await sellers()).stored,
    logs: async () => (await sellers()).logs,
  },
);
