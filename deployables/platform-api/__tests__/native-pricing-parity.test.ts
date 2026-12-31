import { describeParity } from "./native-parity/spec";
import { woken } from "./native-parity/woken";

const reads = () => import("./native-parity/pricing-reads");
const files = () => import("./native-parity/pricing-files");
const policies = () => import("./native-parity/pricing-policies");
const authoring = () => import("./native-parity/pricing-authoring");
const dryRuns = () => import("./native-parity/pricing-dry-runs");
const recommendations = () => import("./native-parity/pricing-recommendations");
const markets = () => import("./native-parity/pricing-markets");
const health = () => import("./native-parity/pricing-health");
const changes = () => import("./native-parity/pricing-changes");
const writes = () => import("./native-parity/pricing-writes");
const economics = () => import("./native-parity/pricing-economics");
const configuration = () => import("./native-parity/pricing-configuration");
const runs = () => import("./native-parity/pricing-run-requests");
const uploads = () => import("./native-parity/pricing-uploads");
const drafts = () => import("./native-parity/pricing-drafts");
const streams = () => import("./native-parity/pricing-streams");

const heard = woken("pricing", (client) => client.query("LISTEN durable_job_events"));

describeParity(
  "the native host answers for Pricing",
  async () => (await import("./native-parity/pricing-subject")).pricing,
  {
    "where an upload of prices stands": async () => (await reads()).uploads,
    "files that a seller saves": async () => (await files()).files,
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
    "jobs that are over": async () => (await streams()).ended,
    "jobs that go on": async () => (await streams()).goingOn,
    "a stream over a release": async () => (await streams()).reconnected,
    "how many streams there are": async () => (await streams()).counted,
    "who may no longer watch": async () => (await streams()).signedOut,
    "streams nobody counts": async () => (await streams()).uncounted,
    "every caller on every change": async () => (await writes()).writers,
    "what a sale would cost": async () => (await economics()).resolved,
    "a seller's own costs": async () => (await writes()).ownCosts,
    "what a sale costs with their own costs": async () => (await economics()).resolved,
    "requests about recommendations": async () => (await writes()).requested(heard),
    "a recommendation that is published": async () => (await writes()).published,
    "dry runs that are asked for": async () => (await runs()).requested(heard),
    "policies that are computed and compared": async () => (await runs()).computed,
    "what a preset comes to": async () => (await drafts()).presets,
    "the listings of a scope": async () => (await drafts()).scopes,
    "every caller on an upload": async () => (await uploads()).writers,
    "uploads that are refused": async () => (await uploads()).refusals,
    "prices that are uploaded": async () => (await uploads()).sent(heard),
    "changes that are refused": async () => (await configuration()).refused,
    "policies and halts that change": async () => (await configuration()).changed,
    "policies of dry runs": async () => (await configuration()).created,
    "changes that have to wait": async () => (await configuration()).heldUp,
    "changes nothing can bring in force": async () => (await configuration()).cleared,
    "prices that are decided on": async () => (await configuration()).decided,
    "a goal in force": async () => (await configuration()).applied,
    "everything stored": async () => (await changes()).stored,
    "changes at once": async () => (await writes()).crowds,
    "dry runs at once": async () => (await runs()).crowds,
    "uploads at once": async () => (await uploads()).crowds,
    "policies and halts at once": async () => (await configuration()).crowds,
    "a host that dies": async () => (await writes()).failures,
    "a host that dies at a dry run": async () => (await runs()).failures,
    "a host that dies at an upload": async () => (await uploads()).failures,
    "a host that dies at a change of a policy": async () => (await configuration()).failures,
  },
);
