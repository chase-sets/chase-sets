import { describeParity } from "./native-parity/spec";

const request = () => import("./native-parity/settlement-payout-request");
const races = () => import("./native-parity/settlement-payout-request-races");
const failures = () => import("./native-parity/settlement-payout-request-failures");
const keys = () => import("./native-parity/settlement-payout-request-keys");

describeParity("the native host pays sellers out", async () => (await request()).settlementPaysOut, {
  "every caller": async () => (await request()).callers,
  "how much is asked for": async () => (await request()).amounts,
  "what is in the way": async () => (await request()).refused,
  "where a payout goes": async () => (await request()).goes,
  "a payout that is sent": async () => (await request()).sent,
  "the same key again": async () => (await request()).repeated,
  "a wallet that has less than its page": async () => (await request()).uncharged,
  "whatever Stripe says": async () => (await request()).unsent,
  "somebody writes to the wallet meanwhile": async () => (await races()).overtaken,
  "somebody else has it": async () => (await races()).takenOver,
  "a key that is taken away": async () => (await keys()).displaced,
  "what is cut short": async () => (await races()).interruptions,
  "a database that fails": async () => (await failures()).failures,
  "a connection that is lost": async () => (await failures()).lost,
  "an answer that is lost": async () => (await failures()).unanswered,
  "many at once": async () => (await races()).races,
  "a host without an account": async () => (await races()).handedBack,
});
