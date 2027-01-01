import { describeParity } from "./native-parity/spec";

const invitations = () => import("./native-parity/agent-invitations");

describeParity(
  "the native host lets agents invite somebody and has the link sent as the TypeScript API does",
  async () => (await import("./native-parity/agent-invitations-subject")).agentInvitations,
  {
    "every caller": async () => (await invitations()).everybody,
    "calls that do not fit": async () => (await invitations()).misfits,
    "an invitation that is sent": async () => (await invitations()).invited,
    "an invitation that is sent again": async () => (await invitations()).again,
    "a link that is not sent": async () => (await invitations()).unsent,
    "more links than an hour has": async () => (await invitations()).limited,
    "databases that fail": async () => (await invitations()).failures,
    "everything stored": async () => (await invitations()).stored,
    "many at once, and a host that dies": async () => (await invitations()).crowds,
    "routes that are left": async () => (await invitations()).left,
    operators: async () => (await invitations()).operating,
    logs: async () => (await invitations()).logs,
  },
  // The TypeScript API asks itself for the link, by the name both are called by.
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true", CHASE_SETS_INTERNAL_API_ORIGIN: "http://api.test" },
);
