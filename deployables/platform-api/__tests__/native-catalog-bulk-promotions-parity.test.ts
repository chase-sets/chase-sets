import { describeParity } from "./native-parity/spec";

const promoting = () => import("./native-parity/catalog-promoting");
const activating = () => import("./native-parity/catalog-activating");
const reapplying = () => import("./native-parity/catalog-reapplying");
const starting = () => import("./native-parity/catalog-starting");
const options = () => import("./native-parity/catalog-options");

describeParity(
  "the native host leaves a promotion of many to the workers, puts a profile in force, and tells what may run",
  async () => (await import("./native-parity/catalog-bulk-promotions-subject")).catalogBulkPromotions,
  {
    "what stands in the way of each card": async () => (await promoting()).shown,
    "what is promoted, one page after another": async () => (await promoting()).chosen,
    "a promotion that somebody confirmed": async () => (await promoting()).admitted,
    "a promotion that is no longer what was confirmed": async () => (await promoting()).moved,
    "a promotion of cards whose set is being imported": async () =>
      (await import("./native-parity/catalog-set-imports")).ofObservations,
    "what was promoted and is named": async () => (await reapplying()).renamed,
    "what was promoted and a scope finds": async () => (await reapplying()).rescoped,
    "a sync of a set": async () => (await starting()).syncs,
    "an import by itself": async () => (await starting()).singles,
    "a way of reading that is put in force": async () => (await activating()).activated,
    "what keeps a way of reading from being put in force": async () => (await activating()).held,
    "a way of reading that breaks its cases": async () => (await activating()).broken,
    "a setting that stops it": async () => (await activating()).closed,
    "what a provider has, as it is kept": async () => (await options()).listed,
    "what is told where nobody may be asked": async () => (await options()).olderLists,
    "what only a provider can tell": async () => (await options()).leftToTypeScript,
    "what the settings let run": async () => (await import("./native-parity/catalog-rollout")).shownToOperators,
  },
);
