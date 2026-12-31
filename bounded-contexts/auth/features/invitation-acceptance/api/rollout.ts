// Every page that accepts an invitation names its attempt, so a request without one is refused.
export const invitationAttemptRollout = { active: true, requireAttempt: true } as const;
