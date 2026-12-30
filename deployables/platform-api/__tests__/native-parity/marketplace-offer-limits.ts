/** How many offers an account and an address may send here. The spec gives both hosts these before either is loaded. */
export const most = { account: 300, address: 500 } as const;

export const limits = {
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX: String(most.account),
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX: String(most.address),
  CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
} as const;
