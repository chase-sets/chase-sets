import { describeParity } from "./native-parity/spec";

const hearing = () => import("./native-parity/settlement-webhook");
const payouts = () => import("./native-parity/settlement-webhook-payouts");
const accounts = () => import("./native-parity/settlement-webhook-accounts");

describeParity("the native host hears Stripe for Settlement", async () => (await hearing()).settlementHears, {
  "who sent it": async () => (await hearing()).signatures,
  "what nobody takes in": async () => (await hearing()).unread,
  "a payout that arrived": async () => (await payouts()).completions,
  "a payout that failed": async () => (await payouts()).failures,
  "news of a payout account": async () => (await accounts()).accounts,
  "news that overtake each other": async () => (await accounts()).overtaken,
  "reports that are cut short": async () => (await accounts()).interruptions,
  "many at once": async () => (await accounts()).crowds,
  "a host that cannot tell who sent it": async () => (await accounts()).leftAlone,
});
