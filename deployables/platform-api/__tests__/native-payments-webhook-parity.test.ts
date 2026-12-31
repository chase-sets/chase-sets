import { describeParity } from "./native-parity/spec";

const hearing = () => import("./native-parity/payments-webhook");
const told = () => import("./native-parity/payments-webhook-told");
const refunds = () => import("./native-parity/payments-webhook-refunds");
const refundRaces = () => import("./native-parity/payments-webhook-refund-races");
const intents = () => import("./native-parity/payments-webhook-intents");
const races = () => import("./native-parity/payments-webhook-races");
const balances = () => import("./native-parity/payments-webhook-balances");

describeParity("the native host hears Stripe for Payments", async () => (await hearing()).paymentsHears, {
  "who sent it": async () => (await hearing()).signatures,
  "what nobody takes in": async () => (await hearing()).unread,
  "how a payment went": async () => (await hearing()).course,
  "a payment that was recorded first": async () => (await told()).creations,
  "what else is told of a payment": async () => (await told()).asides,
  "methods that are saved": async () => (await told()).methods,
  "refunds that nobody asked for": async () => (await refunds()).unasked,
  "refunds that were asked for": async () => (await refunds()).asked,
  "refunds that Stripe did not make": async () => (await refunds()).undone,
  "warnings of a fraud": async () => (await refunds()).warnings,
  "what is told by a payment intent": async () => (await intents()).intents,
  "disputes of money added to a balance": async () => (await balances()).balances,
  "refunds that are cut short": async () => (await refundRaces()).interruptions,
  "many refunds at once": async () => (await refundRaces()).crowds,
  "cards that are declined": async () => (await told()).declines,
  "reports that are cut short": async () => (await races()).interruptions,
  "a login that lacks a right": async () => (await races()).withheld,
  "many at once": async () => (await races()).crowds,
  "what is left to the other host": async () => (await races()).handedOver,
  "a host that cannot tell who sent it": async () => (await races()).leftAlone,
});
