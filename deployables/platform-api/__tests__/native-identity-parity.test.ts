import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/identity-reads");
const members = () => import("./native-parity/identity-members");
const access = () => import("./native-parity/identity-access");
const changes = () => import("./native-parity/identity-changes");
const attempts = () => import("./native-parity/identity-attempts");
const invitations = () => import("./native-parity/identity-invitations");
const profiles = () => import("./native-parity/identity-accounts");
const consents = () => import("./native-parity/identity-consents");
const reports = () => import("./native-parity/identity-reports");
const memberships = () => import("./native-parity/identity-memberships");
const commands = () => import("./native-parity/identity-commands");
const plain = () => import("./native-parity/identity-plain");
const closure = () => import("./native-parity/identity-closure");
const ways = () => import("./native-parity/identity-ways");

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
    "changes that are none": async () => (await attempts()).refused,
    "a name that is changed with a key": async () => (await attempts()).renamed,
    "what came of a change": async () => (await attempts()).looked,
    "every caller on changes and what came of them": async () => (await attempts()).callers,
    "a receipt or a history that is damaged": async () => (await attempts()).damaged,
    "changes that somebody holds up": async () => (await attempts()).heldUp,
    "hosts that die and callers who leave": async () => (await attempts()).failures,
    "somebody who is asked to join with a key": async () => (await invitations()).invited,
    "an invitation that is sent again or cancelled": async () => (await invitations()).ended,
    "every caller on invitations": async () => (await invitations()).inviters,
    "an invitation or its receipt that is damaged": async () => (await invitations()).misread,
    "invitations that somebody holds up": async () => (await invitations()).delayed,
    "hosts that die with an invitation": async () => (await invitations()).died,
    "an account that is named another way": async () => (await profiles()).profiled,
    "an address that is used or given up": async () => (await profiles()).placed,
    "every caller on accounts and addresses": async () => (await profiles()).managers,
    "accounts and addresses that are damaged": async () => (await profiles()).garbled,
    "accounts and addresses that somebody holds up": async () => (await profiles()).detained,
    "hosts that die with an account or an address": async () => (await profiles()).perished,
    "which consent counts": async () => (await consents()).believed,
    "a consent that is taken back": async () => (await consents()).taken,
    "every caller on a consent": async () => (await consents()).givers,
    "a consent or its receipt that is damaged": async () => (await consents()).spoiled,
    "consents that somebody holds up": async () => (await consents()).kept,
    "hosts that die with a consent": async () => (await consents()).fell,
    "an account that is reported": async () => (await reports()).reported,
    "a member whose role changes, who goes and comes back": async () => (await memberships()).moved,
    "every caller on a member": async () => (await memberships()).changers,
    "the last owner of an account": async () => (await memberships()).lasting,
    "a member whose word others rely on": async () => (await memberships()).bound,
    "a member or their receipt that is damaged": async () => (await memberships()).marred,
    "members that somebody holds up": async () => (await memberships()).stalled,
    "hosts that die with a member": async () => (await memberships()).lost,
    "an account that is made, suspended and given a badge": async () => (await commands()).housed,
    "an account that is closed over what is in its wallet": async () => (await closure()).ended,
    "a person who is made, reached and suspended": async () => (await commands()).peopled,
    "a member who is let in and an invitation that is declined": async () => (await commands()).admitted,
    "every caller on commands": async () => (await commands()).commanders,
    "commands that wait for others": async () => (await commands()).rested,
    "names without a key": async () => (await plain()).named,
    "addresses without a key": async () => (await plain()).housed,
    "invitations without a key": async () => (await plain()).asked,
    "members without a key": async () => (await plain()).moved,
    "the last owner without a key": async () => (await plain()).kept,
    "consents without a key": async () => (await plain()).taken,
    "every caller on changes without a key": async () => (await plain()).askers,
    "ways to sign in that staff switches off": async () => (await ways()).switchedOff,
    "ways to sign in of their own": async () => (await ways()).ownWays,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await attempts()).races,
    "many invitations at once": async () => (await invitations()).crowds,
    "many changes of an account at once": async () => (await profiles()).throngs,
    "one consent taken back by many": async () => (await consents()).crowd,
    "many reports at once": async () => (await reports()).pressed,
    "many changes of members at once": async () => (await memberships()).rush,
    "many commands at once": async () => (await commands()).thronged,
    "many changes without a key at once": async () => (await plain()).flocked,
    "the last ways to sign in at once": async () => (await ways()).lastWays,
  },
);
