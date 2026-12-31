import { limits } from "./native-parity/marketplace-offer-limits";
import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-offer-payment-writes");
const attempts = () => import("./native-parity/marketplace-attempts");
const texts = () => import("./native-parity/marketplace-consent-activation");

/** How buyers let their offers be paid for, on databases of their own. */
describeParity(
  "the native host stores what buyers allow to be charged",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).paymentCallers,
    "changes that are refused": async () => (await writes()).paymentRefusals,
    "what can pay": async () => (await writes()).paymentSources,
    "from the first consent to the last end": async () => (await writes()).paymentLives,
    "operations and their names": async () => (await writes()).paymentOperations,
    "what changes before a buyer allows it": async () => (await writes()).paymentsOvertaken,
    "authorizations nobody can read": async () => (await writes()).paymentsDamaged,
    "changes behind another": async () => (await writes()).paymentsHeldUp,
    "changes that broke off": async () => (await writes()).paymentsBroken,
    "what became of them": async () => (await attempts()).became(["offer-payment-authorization.command"]),
    "who puts a text in force": async () => (await texts()).consentCallers,
    "texts that are not put in force": async () => (await texts()).consentRefusals,
    "texts that are put in force": async () => (await texts()).consentsActivated,
    "texts beside another change": async () => (await texts()).consentsHeldUp,
    "texts that broke off": async () => (await texts()).consentsBroken,
    "everything stored": async () => (await writes()).paymentsStored,
    "many at once": async () => (await writes()).paymentRaces,
  },
  limits,
);
