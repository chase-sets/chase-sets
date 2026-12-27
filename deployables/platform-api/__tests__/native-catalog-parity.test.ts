import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/catalog-reads");
const changes = () => import("./native-parity/catalog-changes");

describeParity(
  "the native host answers for the Catalog",
  async () => (await import("./native-parity/catalog-subject")).catalog,
  {
    "every caller on every route": async () => (await reads()).callers,
    lists: async () => (await reads()).lists,
    "one record": async () => (await reads()).details,
    "what a change of many would do": async () => (await reads()).previews,
    dimensions: async () => (await changes()).dimensions,
    "options of a dimension": async () => (await changes()).options,
    fields: async () => (await changes()).fields,
    "localized text": async () => (await changes()).texts,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "two changes at once": async () => (await changes()).overtaken,
    "many changes at once": async () => (await changes()).races,
  },
);
