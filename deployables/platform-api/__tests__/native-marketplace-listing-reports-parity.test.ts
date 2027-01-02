import { limits } from "./native-parity/marketplace-limits";
import { describeParity } from "./native-parity/spec";

const reports = () => import("./native-parity/marketplace-listing-reports");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What accounts and visitors report of listings, on databases of their own. */
describeParity(
  "the native host takes reports of listings",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await reports()).reportCallers,
    "reports that are refused": async () => (await reports()).reportRefusals,
    "reports that are made": async () => (await reports()).reportsMade,
    "enough reports": async () => (await reports()).enoughReports,
    "reports from before": async () => (await reports()).olderReports,
    "other numbers of reports": async () => (await reports()).otherNumbers,
    "requests that rest on a listing": async () => (await reports()).reportsDecidedOn,
    "reports nobody can read": async () => (await reports()).reportsDamaged,
    "reports behind another": async () => (await reports()).reportsHeldUp,
    "a report without an answer": async () => (await reports()).reportsUnanswered,
    "reports that broke off": async () => (await reports()).reportsBroken,
    "what became of them": async () => (await attempts()).became(["listing.report"]),
    "everything stored": async () => (await reports()).reportsStored,
    "many at once": async () => (await reports()).reportRaces,
    "more than one may send": async () => (await reports()).reportsLimited,
  },
  limits,
);
