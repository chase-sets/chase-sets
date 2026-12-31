import { describeParity } from "./native-parity/spec";

const promoting = () => import("./native-parity/catalog-promoting");
const reapplying = () => import("./native-parity/catalog-reapplying");

describeParity(
  "the native host leaves a promotion of many to the workers",
  async () => (await import("./native-parity/catalog-bulk-promotions-subject")).catalogBulkPromotions,
  {
    "what stands in the way of each card": async () => (await promoting()).shown,
    "what is promoted, one page after another": async () => (await promoting()).chosen,
    "a promotion that somebody confirmed": async () => (await promoting()).admitted,
    "a promotion that is no longer what was confirmed": async () => (await promoting()).moved,
    "what was promoted and is named": async () => (await reapplying()).renamed,
    "what was promoted and a scope finds": async () => (await reapplying()).rescoped,
  },
);
