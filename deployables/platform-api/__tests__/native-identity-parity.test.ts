import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/identity-reads");
const members = () => import("./native-parity/identity-members");
const access = () => import("./native-parity/identity-access");
const changes = () => import("./native-parity/identity-changes");

describeParity(
  "the native host answers for Identity",
  async () => (await import("./native-parity/identity-subject")).identity,
  {
    "what a caller is shown as": async () => (await reads()).display,
    "one account": async () => (await reads()).account,
    "the list of accounts": async () => (await reads()).accountList,
    "where an account has things sent": async () => (await reads()).addresses,
    "what a user agreed to": async () => (await reads()).consents,
    "how a user wants pages shown": async () => (await reads()).preferences,
    "the people themselves": async () => (await members()).userReads,
    "who belongs to an account": async () => (await members()).memberReads,
    "who is asked to join one": async () => (await members()).invitationReads,
    "the keys programs sign in with": async () => (await access()).keyReads,
    "who has access and what needs somebody": async () => (await access()).hubHome,
    "who has access to one account": async () => (await access()).hubAccount,
    "the account of a user": async () => (await access()).userLinks,
    "every caller on the two of the hub that name somebody": async () => (await access()).hubCallers,
    "agents that may look and agents that may change": async () => (await reads()).agents,
    "an administrator's agent": async () => (await reads()).agentOfAnAdministrator,
    "every caller on every route": async () => (await reads()).callers,
    "streams nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "a profile that changes": async () => (await changes()).changed,
    "founder numbers that run out": async () => (await changes()).full,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);
