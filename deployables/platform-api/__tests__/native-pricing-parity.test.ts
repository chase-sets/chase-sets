import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/pricing-reads");
const policies = () => import("./native-parity/pricing-policies");
const authoring = () => import("./native-parity/pricing-authoring");
const dryRuns = () => import("./native-parity/pricing-dry-runs");
const recommendations = () => import("./native-parity/pricing-recommendations");
const markets = () => import("./native-parity/pricing-markets");
const health = () => import("./native-parity/pricing-health");
const changes = () => import("./native-parity/pricing-changes");

describeParity(
  "the native host answers for Pricing",
  async () => (await import("./native-parity/pricing-subject")).pricing,
  {
    "where an upload of prices stands": async () => (await reads()).uploads,
    "what a seller's repricing needs": async () => (await reads()).attention,
    "how many prices a day has changed": async () => (await reads()).budgets,
    "what repricing made of each listing": async () => (await reads()).activity,
    "a seller's policies and their halt": async () => (await policies()).repricing,
    "policies that a seller changes": async () => (await policies()).changed,
    "what a seller can make a policy of": async () => (await authoring()).authoring,
    "categories without Catalog": async () => (await authoring()).withoutCatalog,
    "what a policy would do": async () => (await dryRuns()).previews,
    "what a seller is recommended": async () => (await recommendations()).recommended,
    "what a product sold for": async () => (await markets()).sales,
    "the market of a card": async () => (await markets()).publicPages,
    "what each policy comes to": async () => (await health()).verdicts,
    "goals a seller asks for": async () => (await health()).goals,
    "a stock of many pages": async () => (await health()).pages,
    "every caller on every route": async () => (await reads()).callers,
    "policies that say otherwise": async () => (await changes()).policies,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);
