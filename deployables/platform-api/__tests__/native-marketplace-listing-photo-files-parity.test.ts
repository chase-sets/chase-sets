import { describeParity } from "./native-parity/spec";

const files = () => import("./native-parity/marketplace-listing-photo-files");

/**
 * The photos a seller sends of a listing, on databases of their own. The native host is told two files more: the
 * program that makes the pictures, built from this tree, and the libvips it does so with.
 */
describeParity(
  "the native host keeps the photos a seller sends of a listing",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    // How often an account may have a picture is counted by each host, so this comes before a host is replaced.
    "every caller": async () => (await files()).fileCallers,
    "photos that are refused": async () => (await files()).fileRefusals,
    "photos that come, and take another's place": async () => (await files()).filesAdded,
    "pictures that are shown": async () => (await files()).filesShown,
    "photos behind another change": async () => (await files()).filesHeldUp,
    "photos in line": async () => (await files()).filesInLine,
    "photos that broke off": async () => (await files()).filesBroken,
    "photos the TypeScript API takes": async () => (await files()).filesLeft,
    "everything stored": async () => (await files()).filesStored,
    "many at once": async () => (await files()).fileRaces,
  },
  {
    NATIVE_LISTING_PICTURE_MAKER: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_MAKER ?? "",
    NATIVE_LISTING_PICTURE_LIBRARY: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_LIBRARY ?? "",
  },
);
