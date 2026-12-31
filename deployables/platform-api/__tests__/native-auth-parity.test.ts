import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/auth-reads");
const changes = () => import("./native-parity/auth-changes");
const current = () => import("./native-parity/auth-current");
const sessions = () => import("./native-parity/auth-sessions");
const signingIn = () => import("./native-parity/auth-signing-in");
const passkeys = () => import("./native-parity/auth-passkeys");
const requests = () => import("./native-parity/auth-requests");
const guests = () => import("./native-parity/auth-guests");
const passwords = () => import("./native-parity/auth-password-change");
const removals = () => import("./native-parity/auth-passkey-removal");
const invitations = () => import("./native-parity/auth-invitations");
const codes = () => import("./native-parity/auth-codes");
const links = () => import("./native-parity/auth-links");
const guards = () => import("./native-parity/auth-guards");

describeParity("the native host answers for Auth", async () => (await import("./native-parity/auth-subject")).auth, {
  "where a user is signed in": async () => (await reads()).own,
  "where everybody is signed in": async () => (await reads()).everybody,
  "an administrator's agent": async () => (await reads()).agentOfAnAdministrator,
  "one sign-in": async () => (await reads()).one,
  "the passkeys of the person signed in": async () => (await reads()).ownPasskeys,
  "whose logins are taken": async () => (await reads()).whichProviders,
  "every caller on every route": async () => (await reads()).callers,
  "who is signed in": async () => (await current()).whoIsSignedIn,
  "reads after a write": async () => (await changes()).readAfterWrite,
  "a sign-in that ends": async () => (await changes()).ended,
  "who may end or move a sign-in": async () => (await sessions()).changers,
  "a sign-in that moves": async () => (await sessions()).moved,
  "a sign-in where it is now": async () => (await sessions()).carried,
  "somebody who changes": async () => (await current()).whoChanges,
  "a sign-in others rely on": async () => (await sessions()).relying,
  "a sign-in that is held": async () => (await sessions()).stalled,
  "answers that are lost": async () => (await sessions()).lost,
  "a sign-in by password": async () => (await signingIn()).byPassword,
  "a password hashed anew": async () => (await signingIn()).hashedAnew,
  "the account of a sign-in": async () => (await signingIn()).whichAccount,
  "a sign-in that ends as it begins": async () => (await signingIn()).endedMeanwhile,
  "too many wrong passwords": async () => (await signingIn()).tooMany,
  "sign-ins that are lost": async () => (await signingIn()).lostSignIns,
  "what a passkey is to sign": async () => (await passkeys()).toSign,
  "asking for too much to sign": async () => (await passkeys()).askingTooOften,
  "a sign-in by passkey": async () => (await passkeys()).byPasskey,
  "a passkey that is not the one": async () => (await passkeys()).unfitPasskeys,
  "a passkey that lets nobody in": async () => (await passkeys()).refusedPasskeys,
  "passkeys that are lost": async () => (await passkeys()).lostPasskeys,
  "a checkout as a guest": async () => (await guests()).guests,
  "a guest who leaves and is not told": async () => (await guests()).lostGuests,
  "a link that is asked for": async () => (await requests()).askingForALink,
  "a code that is asked for": async () => (await requests()).askingForACode,
  "too many that are asked for": async () => (await requests()).askingOften,
  "who may register": async () => (await requests()).whoMayRegister,
  "links and codes that are lost": async () => (await requests()).lostRequests,
  "a password that is changed": async () => (await passwords()).changing,
  "a password that is not changed": async () => (await passwords()).refusing,
  "a password that is put back": async () => (await passwords()).putBack,
  "too many wrong ones at a change": async () => (await passwords()).often,
  "a change by somebody who is signed out meanwhile": async () => (await passwords()).signedOutMeanwhile,
  "changes that are lost": async () => (await passwords()).lostChanges,
  "a passkey that is removed": async () => (await removals()).removals,
  "a passkey that is not removed": async () => (await removals()).removalsRefused,
  "a login that is left": async () => (await removals()).loginsLeft,
  "removals that are lost": async () => (await removals()).lostRemovals,
  "an invitation before it is accepted": async () => (await invitations()).lookingAtOne,
  "a link to an invitation": async () => (await invitations()).askingForOne,
  "a link behind Identity": async () => (await invitations()).behindIdentity,
  "too many links to an invitation": async () => (await invitations()).askingForMany,
  "links to an invitation that are lost": async () => (await invitations()).lostLinks,
  "a code that is used": async () => (await codes()).usingACode,
  "a code that is refused": async () => (await codes()).refusedCodes,
  "a first proof": async () => (await codes()).firstProofs,
  "somebody who registers": async () => (await codes()).registering,
  "codes that are lost": async () => (await codes()).lostCodes,
  "a link that is used": async () => (await links()).usingALink,
  "a link that is refused": async () => (await links()).refusedLinks,
  "a first proof by a link": async () => (await links()).firstProofs,
  "somebody who registers with a link": async () => (await links()).registering,
  "links that are lost": async () => (await links()).lostLinks,
  "agents whose end is recorded": async () => (await codes()).recordedEnds,
  "routes with a guard of their own": async () => (await guards()).guarded,
  "relayed requests": async () => (await changes()).relayed,
  "everything stored": async () => (await changes()).stored,
  "changes of passwords stored": async () => (await passwords()).storedChanges,
  "removals stored": async () => (await removals()).storedRemovals,
  "links and codes stored": async () => (await requests()).storedRequests,
  "links to invitations stored": async () => (await invitations()).storedLinks,
  "codes that were used stored": async () => (await codes()).storedCodes,
  "many at once": async () => (await sessions()).rush,
  "many who sign in at once": async () => (await signingIn()).rushToSignIn,
  "one signature many times": async () => (await passkeys()).rushOfPasskeys,
  "many who ask at once": async () => (await requests()).rushOfRequests,
  "many links to an invitation at once": async () => (await invitations()).rushOfLinks,
  "many changes at once": async () => (await passwords()).rushOfChanges,
  "many removals at once": async () => (await removals()).rushOfRemovals,
  "many codes at once": async () => (await codes()).rushOfCodes,
  "many who use links at once": async () => (await links()).rushOfLinks,
  "many who leave at once": async () => (await guests()).rushOfGuests,
});
