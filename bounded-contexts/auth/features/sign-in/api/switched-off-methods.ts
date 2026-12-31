import { isSocialLoginProviderKey } from "@chase-sets/auth-context";
import type { IdentityAuthMutationClient } from "../../../support/api-support/support";
import type { AuthServices } from "../../../support/runtime-support/services";
import type { AuthMethod } from "../../sessions/domain/auth-flow";

type Identity = Pick<IdentityAuthMutationClient, "readContactProof">;

/** From Identity itself, because Auth's copy can be behind. */
export async function readSwitchedOffMethods(identity: Identity, userId: string): Promise<readonly string[]> {
  return (await identity.readContactProof({ userId })).switchedOffAuthMethods ?? [];
}

const identityMethodOf = (method: AuthMethod) => (isSocialLoginProviderKey(method) ? "social-login" : method);

/**
 * Whether somebody switched this way to sign in off for a User. Asked of
 * Identity itself, because Auth's copy can be behind; when Identity does not
 * answer, this throws and nobody is signed in. Every sign-in asks before it
 * changes anything, and answers as it does for a proof that is no good.
 */
export async function isSignInMethodSwitchedOff(identity: Identity, userId: string, method: AuthMethod) {
  return (await readSwitchedOffMethods(identity, userId)).includes(identityMethodOf(method));
}

/**
 * What a signed-in person who adds a way to sign in may do about one that is
 * switched off: turn it on, unless their own Session was started with it.
 */
export async function readMethodAddition(
  services: Pick<AuthServices, "sessions">,
  identity: Identity,
  params: Readonly<{ userId: string; sessionId: string | null; method: AuthMethod }>,
): Promise<"on" | "turns-on" | "refused"> {
  if (!(await isSignInMethodSwitchedOff(identity, params.userId, params.method))) return "on";
  const session = params.sessionId ? await services.sessions.getSessionState(params.sessionId) : null;
  const startedWith = session?.authenticationMethod;
  return startedWith && identityMethodOf(startedWith) !== identityMethodOf(params.method) ? "turns-on" : "refused";
}
