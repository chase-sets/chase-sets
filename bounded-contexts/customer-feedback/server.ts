/**
 * Public server surface of the Customer Feedback context.
 *
 * It names only what other packages and the scheduled job registry use. Slices of this context import
 * each other's files directly.
 *
 * It is intentionally React-free (structure rule R44): this surface is for
 * request/SSR and cross-context contract composition only.
 */
export type { CustomerFeedbackServices } from "./support/runtime-support/services";

export { createCustomerFeedbackAttentionDigestRunners } from "./features/attention/integrations/worker/digest-job";
