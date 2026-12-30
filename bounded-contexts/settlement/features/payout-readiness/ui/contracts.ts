import type { PayoutSetupDecision } from "../domain/setup-progress";
import type { SettlementPayoutReadinessRow as PayoutReadinessProjection } from "../read-model/queries";

/** A seller's payout readiness as the API answers it: the projected row with the setup decision beside it. */
export type SettlementPayoutReadinessRow = PayoutReadinessProjection & PayoutSetupDecision;
