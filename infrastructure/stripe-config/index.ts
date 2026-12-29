import webhookEventRegistry from "./webhook-events.json" with { type: "json" };

export const STRIPE_API_VERSION = webhookEventRegistry.apiVersion;

/**
 * How long any Stripe request may take, reads and writes alike. Keep it below the database's 15-second
 * idle-in-transaction limit, because some requests are sent while a transaction is open.
 */
export const STRIPE_REQUEST_TIMEOUT_MS = 10_000;

export const STRIPE_PAYMENT_WEBHOOK_EVENTS = webhookEventRegistry.payment;

export const STRIPE_CONNECT_ACCOUNT_WEBHOOK_EVENTS = webhookEventRegistry.connectAccounts;

export const STRIPE_CONNECT_MONEY_MOVEMENT_WEBHOOK_EVENTS = webhookEventRegistry.connectMoneyMovement;

export function stripeWebhookEventsForConnectAccountsApi(accountsApi: "v1" | "v2") {
  return [
    ...STRIPE_PAYMENT_WEBHOOK_EVENTS,
    ...STRIPE_CONNECT_ACCOUNT_WEBHOOK_EVENTS[accountsApi],
    ...STRIPE_CONNECT_MONEY_MOVEMENT_WEBHOOK_EVENTS,
  ];
}
