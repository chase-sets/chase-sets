import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/auth-reads");
const changes = () => import("./native-parity/auth-changes");
const current = () => import("./native-parity/auth-current");
const sessions = () => import("./native-parity/auth-sessions");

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
  "relayed requests": async () => (await changes()).relayed,
  "everything stored": async () => (await changes()).stored,
  "many at once": async () => (await sessions()).rush,
});
