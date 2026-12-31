import {
  currentAuthSessionIdOf,
  resolveRecentAuthenticationStatus,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import type { IdentityAuthMutationClient } from "../../../support/api-support/support";
import {
  listPasskeyCredentials,
  otherWaysToSignIn,
  removePasskeyCredential,
  requireLiveSession,
  stopOtherSignIns,
} from "../../../support/auth-support/store";
import type { AuthServices } from "../../../support/runtime-support/services";
import { isEndedSocialLogin } from "./first-proof";
import { endOtherSignIns } from "./other-sign-ins";
import { PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES } from "./password-change";
import { enqueueSignInMethodChanged } from "./sign-in-method-notice";
import { readSwitchedOffMethods } from "./switched-off-methods";

export type PasskeyRemovalRefusal = "session_required" | "recent_sign_in_required" | "last_sign_in_method";

export type PasskeyRemovalResult =
  | Readonly<{ kind: "refused"; code: PasskeyRemovalRefusal }>
  | Readonly<{ kind: "removed"; endedSessionCount: number; identityWrites: readonly unknown[] }>;

type PasskeyIdentity = Pick<
  IdentityAuthMutationClient,
  "disablePasskeySignIn" | "readContactProof" | "registerPasskeyCredential" | "resolveSocialLoginSubject"
>;

/**
 * The person's passkeys, newest first, each by Auth's own id: never the
 * authenticator's credential id, its key or its counter. `otherWays` is how
 * they can sign in without any one of them (with "passkey", another one);
 * `canRemove` is false while there is none. A way that somebody switched off is
 * none of them.
 */
export async function listOwnPasskeys(
  services: Pick<AuthServices, "db" | "identity" | "socialLoginProviders">,
  identity: Pick<PasskeyIdentity, "readContactProof">,
  userId: string,
) {
  const passkeys = await listPasskeyCredentials(services.db, userId);
  const items = passkeys.map((passkey) => {
    const [addedAt, writtenAt] = [new Date(passkey.created_at), new Date(passkey.updated_at)];
    return {
      id: passkey.credential_id,
      addedAt: addedAt.toISOString(),
      lastUsedAt: writtenAt > addedAt ? writtenAt.toISOString() : null,
    };
  });
  const otherWays = new Set<string>();
  if (items[0]) {
    const switchedOff = await readSwitchedOffMethods(identity, userId);
    for (const way of await otherWaysToSignIn(services.db, { userId, credentialId: items[0].id })) {
      if (!switchedOff.includes(way)) otherWays.add(way);
    }
    if (!switchedOff.includes("social-login")) {
      for (const { providerName } of await listLinkedLogins(services, userId)) otherWays.add(providerName);
    }
  }
  return { items, otherWays: [...otherWays], canRemove: otherWays.size > 0 };
}

/**
 * Removes a passkey of the person signed in with `actor`'s own Session, then
 * ends their other Sessions, as a password change does. Every step can run
 * again, so the same request finishes a removal that stopped part way. Throws
 * `SessionEndedError` when that Session is no longer signed in.
 */
export async function removePasskey(
  services: Pick<AuthServices, "db" | "identity" | "pool" | "sessions" | "socialLoginProviders">,
  input: Readonly<{
    actor: ResolvedActor;
    passkeyId: string;
    /** Where the Security page is, for the email that tells them. */
    pageOrigin: string;
    context: EventStoreContext;
    identity: PasskeyIdentity;
  }>,
): Promise<PasskeyRemovalResult> {
  // Guests and agents act through synthetic handles, never through a Session of the person's own.
  const sessionId = currentAuthSessionIdOf(input.actor);
  if (!sessionId || input.actor.agentGrant) return { kind: "refused", code: "session_required" };
  const { recentlyAuthenticated } = resolveRecentAuthenticationStatus(input.actor, {
    maxAgeMinutes: PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES,
  });
  if (!recentlyAuthenticated) return { kind: "refused", code: "recent_sign_in_required" };

  const { userId } = input.actor;
  const switchedOff = await readSwitchedOffMethods(input.identity, userId);
  const hasSocialLogin =
    !switchedOff.includes("social-login") && (await ownsLinkedLogin(services, input.identity, userId));
  const outcome = await withPgTransaction(
    services.pool,
    async (db) => {
      await requireLiveSession(db, { userId, sessionId });
      const credentialId = input.passkeyId;
      const removal = await removePasskeyCredential(db, { userId, credentialId, hasSocialLogin, switchedOff });
      if (removal === "removed") {
        const { pageOrigin, context } = input;
        await enqueueSignInMethodChanged(db, { userId, change: "passkey-removed", pageOrigin, context });
      }
      if (removal !== "only-way") await stopOtherSignIns(db, { userId, sessionId });
      return removal;
    },
    // Each statement sees what the removal it waited for committed.
    { isolationLevel: "read committed" },
  );
  if (outcome === "only-way") return { kind: "refused", code: "last_sign_in_method" };

  const endedSessionCount = await endOtherSignIns(services, { userId, sessionId, context: input.context });
  return { kind: "removed", endedSessionCount, identityWrites: await settleMethod(services, input.identity, userId) };
}

/** Tells Identity that passkeys no longer sign a User in once none is left. */
async function settleMethod(services: Pick<AuthServices, "db">, identity: PasskeyIdentity, userId: string) {
  if ((await listPasskeyCredentials(services.db, userId)).length > 0) return [];
  const disabled = await identity.disablePasskeySignIn({ userId });
  // One added meanwhile had turned the method on before this turned it off.
  const [added] = await listPasskeyCredentials(services.db, userId);
  return added
    ? [disabled, await identity.registerPasskeyCredential({ userId, credentialId: added.credential_id })]
    : [disabled];
}

type LinkedLogin = Parameters<IdentityAuthMutationClient["resolveSocialLoginSubject"]>[0];

/** The logins linked to a User whose provider this host signs people in with. */
async function listLinkedLogins(
  services: Pick<AuthServices, "db" | "identity" | "socialLoginProviders">,
  userId: string,
): Promise<readonly LinkedLogin[]> {
  const user = await services.identity.getUser(userId);
  const usable: LinkedLogin[] = [];
  for (const link of (user?.social_login_links ?? []) as readonly LinkedLogin[]) {
    if (!services.socialLoginProviders.some((provider) => provider.providerName === link.providerName)) continue;
    if (!(await isEndedSocialLogin(services.db, user!, link))) usable.push(link);
  }
  return usable;
}

/** Whether a linked login signs this User in: Identity's ownership claim decides that, not Auth's copy of the link. */
async function ownsLinkedLogin(
  services: Pick<AuthServices, "db" | "identity" | "socialLoginProviders">,
  identity: PasskeyIdentity,
  userId: string,
) {
  for (const { providerName, providerSubject } of await listLinkedLogins(services, userId)) {
    const owner = await identity.resolveSocialLoginSubject({ providerName, providerSubject });
    if (owner.status === "owned" && owner.userId === userId) return true;
  }
  return false;
}
