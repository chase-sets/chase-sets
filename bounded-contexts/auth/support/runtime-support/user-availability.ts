/** The User exists and is not active, so no way of signing in may start a Session for it. */
export class UserUnavailableError extends Error {
  constructor() {
    super("User is not active.");
    this.name = "UserUnavailableError";
  }
}

/** False for a User that Auth's copy does not have yet: a person just made may sign in before it arrives. */
export function isUserUnavailable(user: Readonly<{ status: string }> | null): boolean {
  return user !== null && user.status !== "active";
}
