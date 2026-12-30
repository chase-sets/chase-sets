/** How many offers an account and an address may send here. The spec gives both hosts these before either is loaded. */
export const most = { account: 300, address: 500 } as const;

/** How many of the acceptances. A seller accepts most of what is accepted here. */
export const mostAccepted = { account: 2_500, address: 1_500 } as const;

export const limits = {
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_ACCOUNT_MAX: String(most.account),
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_SUBMIT_IP_MAX: String(most.address),
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_MAX: String(mostAccepted.account),
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_MAX: String(mostAccepted.address),
  CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
} as const;
