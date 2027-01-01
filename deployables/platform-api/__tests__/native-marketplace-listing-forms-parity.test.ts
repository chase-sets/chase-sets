import { describeParity } from "./native-parity/spec";

const forms = () => import("./native-parity/marketplace-pictured-listings");

/**
 * New listings that a seller's page sends with their photos, on databases of their own. The native host is told two
 * files more: the program that makes the pictures, built from this tree, and the libvips it does so with.
 */
describeParity(
  "the native host stores the listings a seller sends with photos",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "listings with photos": async () => (await forms()).picturesListed,
    "listings with photos that are refused": async () => (await forms()).picturesRefused,
    "requests that rest on a listing": async () => (await forms()).picturesDecidedOn,
    "listings that broke off": async () => (await forms()).picturesBroken,
    "listings behind another": async () => (await forms()).picturesHeldUp,
    "listings without an answer": async () => (await forms()).picturesUnanswered,
    "listings the TypeScript API takes": async () => (await forms()).picturesLeft,
    "everything stored": async () => (await forms()).picturesStored,
    "many at once": async () => (await forms()).pictureRaces,
  },
  {
    NATIVE_LISTING_PICTURE_MAKER: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_MAKER ?? "",
    NATIVE_LISTING_PICTURE_LIBRARY: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_LIBRARY ?? "",
  },
);
