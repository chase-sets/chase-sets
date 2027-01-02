import { describeParity } from "./native-parity/spec";

const pictures = () => import("./native-parity/fulfillment-intake-pictures");

/**
 * The pictures a facility takes of what arrived, on databases of their own. The native host is told two files more: the
 * program that draws them anew, built from this tree, and the libvips it does so with.
 */
describeParity(
  "the native host keeps the pictures a facility takes",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillment,
  {
    "every caller": async () => (await pictures()).pictureCallers,
    "pictures that come": async () => (await pictures()).picturesTaken,
    "pictures that are refused": async () => (await pictures()).pictureRefusals,
    "pictures the TypeScript API takes": async () => (await pictures()).picturesLeft,
    "many pictures at once": async () => (await pictures()).picturesAtOnce,
  },
  {
    NATIVE_LISTING_PICTURE_MAKER: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_MAKER ?? "",
    NATIVE_LISTING_PICTURE_LIBRARY: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_LIBRARY ?? "",
  },
);
