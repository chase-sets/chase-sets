/** How many of each an account may send here. The spec gives both hosts these before either is loaded. */
export const most = { authored: 600, reported: 600 } as const;

export const limits = {
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_REVIEW_AUTHORING_MAX: String(most.authored),
  CHASE_SETS_RATE_LIMIT_MARKETPLACE_REPORT_LISTING_SUBMIT_MAX: String(most.reported),
} as const;
