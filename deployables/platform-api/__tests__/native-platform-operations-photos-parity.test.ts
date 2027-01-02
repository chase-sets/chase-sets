import { describeParity } from "./native-parity/spec";

const photos = () => import("./native-parity/platform-operations-support-photos");
const failures = () => import("./native-parity/platform-operations-support-photo-failures");

/**
 * The photos of a support case, on databases of their own. The native host is told two files more: the program that
 * draws the photos anew, built from this tree, and the libvips it does so with.
 */
describeParity(
  "the native host keeps and shows the photos of a support case",
  async () => (await import("./native-parity/platform-operations-subject")).platformOperations,
  {
    "every caller": async () => (await photos()).callers,
    "staff who were given every case": async () => (await photos()).grants,
    "photos of a case": async () => (await photos()).kept,
    "photos that are refused": async () => (await photos()).refusals,
    "photos of an order that are refused": async () => (await photos()).intakeRefusals,
    "photos before their case": async () => (await photos()).beforeCase,
    "photos the bucket does not show": async () => (await failures()).shown,
    "photos the bucket does not take": async () => (await failures()).untaken,
    "photos of hosts that die and callers who leave": async () => (await failures()).broken,
    "photos the TypeScript API takes": async () => (await failures()).left,
    "everything stored": async () => (await failures()).everything,
    "many at once": async () => (await failures()).races,
  },
  {
    NATIVE_LISTING_PICTURE_MAKER: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_MAKER ?? "",
    NATIVE_LISTING_PICTURE_LIBRARY: process.env.PLATFORM_API_NATIVE_PARITY_PICTURE_LIBRARY ?? "",
  },
);
