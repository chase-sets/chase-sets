import { limits } from "./native-parity/marketplace-limits";
import { describeParity } from "./native-parity/spec";

const reviews = () => import("./native-parity/marketplace-review-writes");
const states = () => import("./native-parity/marketplace-review-states");
const reports = () => import("./native-parity/marketplace-review-reports");
const policies = () => import("./native-parity/marketplace-policy-changes");
const settings = () => import("./native-parity/marketplace-seller-settings");
const stock = () => import("./native-parity/marketplace-unlisted-changes");
const drafts = () => import("./native-parity/marketplace-drafts");
const previews = () => import("./native-parity/marketplace-previews");
const together = () => import("./native-parity/marketplace-review-races");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What Marketplace is told, on databases of their own. */
describeParity(
  "the native host stores what Marketplace is told",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller on every route": async () => (await reviews()).callers,
    "reviews that are refused": async () => (await reviews()).refusals,
    "reviews and what follows": async () => (await reviews()).written,
    "reviews that are taken back": async () => (await reviews()).withdrawn,
    "reviews support looks at": async () => (await states()).supported,
    "reviews as they were left": async () => (await states()).histories,
    "attempts nobody can read": async () => (await states()).damaged,
    "reviews that are reported": async () => (await reports()).reported,
    "reports nobody can read": async () => (await reports()).damaged,
    // Before a host dies: a new one counts from nothing.
    "more than an account may send": async () => (await together()).limited,
    "changes behind another": async () => (await together()).heldUp,
    "changes that broke off": async () => (await together()).failures,
    "everyone who would change a policy": async () => (await policies()).writers,
    "limits that are none": async () => (await policies()).gateRefusals,
    "limits that change": async () => (await policies()).gateChanges,
    "drafts that are refused": async () => (await policies()).draftRefusals,
    "drafts of every form": async () => (await policies()).draftsMade,
    "back to an older policy": async () => (await policies()).rollbacks,
    "policies behind another": async () => (await policies()).policiesTogether,
    "everyone who would change a setting": async () => (await settings()).settingCallers,
    "settings that are refused": async () => (await settings()).settingRefusals,
    "how many orders at once": async () => (await settings()).limitsSet,
    "time away": async () => (await settings()).timeAway,
    "names a form prepared": async () => (await settings()).settingsPrepared,
    "settings that broke off": async () => (await settings()).settingsBroken,
    "everyone who would change a review of stock": async () => (await stock()).reviewCallers,
    "reviews of stock that are refused": async () => (await stock()).reviewRefusals,
    "reviews of stock that change": async () => (await stock()).reviewsChanged,
    "reviews of stock that broke off": async () => (await stock()).reviewsBroken,
    "everyone who would ask what became of a change": async () => (await attempts()).attemptCallers,
    "questions that are refused": async () => (await attempts()).attemptRefusals,
    "changes nobody can read": async () => (await attempts()).attemptsDamaged,
    "what became of them": async () =>
      (await attempts()).became([
        "review.submit",
        "review.reply",
        "review.report",
        "seller.away",
        "seller.availability",
        "seller.order-capacity",
      ]),
    "everything stored": async () => (await states()).stored,
    "many at once": async () => (await together()).races,
    "many policies at once": async () => (await policies()).policyRaces,
    "many settings at once": async () => (await settings()).settingRaces,
    "many changes of a review of stock at once": async () => (await stock()).reviewRaces,
    "everyone who would keep a draft": async () => (await drafts()).draftCallers,
    "drafts of listings that are refused": async () => (await drafts()).draftRefusals,
    "drafts of listings that are kept": async () => (await drafts()).draftsKept,
    "more drafts than an address may send": async () => (await drafts()).draftsLimited,
    "everyone who would ask what a listing comes to": async () => (await previews()).previewCallers,
    "what a seller would be paid": async () => (await previews()).quotes,
    "what the units of a listing would leave": async () => (await previews()).pricesOfListings,
    "sellers without terms": async () => (await previews()).withoutTerms,
    "sellers only Identity knows": async () => (await previews()).knownByIdentity,
    "what the standard terms leave": async () => (await previews()).standardTerms,
    "what evidence an item would need": async () => (await previews()).evidenceNeeded,
    "more questions than an address may ask": async () => (await previews()).questionsLimited,
  },
  limits,
);
