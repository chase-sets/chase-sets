import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/auth-reads");
const changes = () => import("./native-parity/auth-changes");

describeParity("the native host answers for Auth", async () => (await import("./native-parity/auth-subject")).auth, {
  "where a user is signed in": async () => (await reads()).own,
  "where everybody is signed in": async () => (await reads()).everybody,
  "an administrator's agent": async () => (await reads()).agentOfAnAdministrator,
  "one sign-in": async () => (await reads()).one,
  "the passkeys of the person signed in": async () => (await reads()).ownPasskeys,
  "whose logins are taken": async () => (await reads()).whichProviders,
  "every caller on every route": async () => (await reads()).callers,
  "reads after a write": async () => (await changes()).readAfterWrite,
  "a sign-in that ends": async () => (await changes()).ended,
  "relayed requests": async () => (await changes()).relayed,
  "everything stored": async () => (await changes()).stored,
});
