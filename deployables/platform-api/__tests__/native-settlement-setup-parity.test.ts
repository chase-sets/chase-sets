import { describeParity } from "./native-parity/spec";

const setup = () => import("./native-parity/settlement-setup");
const destinations = () => import("./native-parity/settlement-destinations");
const found = () => import("./native-parity/settlement-setup-found");
const races = () => import("./native-parity/settlement-setup-races");

describeParity("the native host sets payout accounts up", async () => (await setup()).settlementSetsUp, {
  "every caller on every route": async () => (await setup()).callers,
  "a form for an account": async () => (await setup()).begun,
  "where a seller is reached": async () => (await setup()).contacts,
  "a setup looked at again": async () => (await setup()).refreshed,
  "where an account is paid out to": async () => (await destinations()).destinations,
  "an account that was made before": async () => (await found()).found,
  "a new seller": async () => (await found()).young,
  "where an account is changed": async () => (await races()).managed,
  "what is cut short": async () => (await races()).interruptions,
  "somebody else is first": async () => (await races()).overtaken,
  "many at once": async () => (await races()).races,
  "a host without an account": async () => (await races()).handedBack,
});
