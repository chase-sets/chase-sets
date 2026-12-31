import { describeParity } from "./native-parity/spec";

const asking = () => import("./native-parity/settlement-stripe");
const previewing = () => import("./native-parity/settlement-preview");

describeParity("the native host asks Stripe for Settlement", async () => (await asking()).settlementAtStripe, {
  "every caller on every route": async () => (await asking()).callers,
  "balances as Stripe tells them": async () => (await asking()).balances,
  "what goes wrong at Stripe": async () => (await asking()).failures,
  "the health of money": async () => (await asking()).health,
  "reads after a write": async () => (await asking()).readAfterWrite,
  "how much may be asked for": async () => (await previewing()).amounts,
  "a payout and the balance at Stripe": async () => (await previewing()).funds,
  "what a payout costs": async () => (await previewing()).fees,
  "what is in the way of a payout": async () => (await previewing()).reasons,
  "a setup looked at again": async () => (await previewing()).checked,
  "a host without an account": async () => (await asking()).handedBack,
});
