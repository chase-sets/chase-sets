import {
  currentAuthSessionIdOf,
  resolveRecentAuthenticationStatus,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { IdentityAuthMutationClient } from "../../../support/api-support/support";
import {
  consumeAccountSelectionTokensForUser,
  listOtherLiveSessionIds,
  readPasswordCredentialForChange,
  replacePasswordCredential,
} from "../../../support/auth-support/store";
import { revokeSession, type AuthServices } from "../../../support/runtime-support/services";
import { SessionRefusalError } from "../../sessions/domain/domain";

/**
 * How recent a sign-in must be to stand in for the current password. It is the
 * window Auth already uses before an operator grants an agent access. The
 * marketplace Security page says the number in its words (`security_password_*`).
 */
export const PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES = 10;

/**
 * How long after a change the same request still counts as its retry: its
 * current password is by then the old one, so only the new one can match.
 */
const PASSWORD_CHANGE_RETRY_WINDOW_MINUTES = 10;

export type PasswordChangeRefusal =
  | "session_required"
  | "new_password_required"
  | "recent_sign_in_required"
  | "current_password_required"
  | "current_password_incorrect"
  | "new_password_unchanged"
  | "password_change_conflict";

export type PasswordChangeResult =
  | Readonly<{ kind: "refused"; code: PasswordChangeRefusal }>
  | Readonly<{ kind: "changed"; endedSessionCount: number; credential: unknown }>;

type PasswordChangeInput = Readonly<{
  actor: ResolvedActor;
  /** Null when the person left it out, which only a recent sign-in allows. */
  currentPassword: string | null;
  newPassword: string;
  context: EventStoreContext;
  identity: Pick<IdentityAuthMutationClient, "enablePasswordCredential">;
}>;

/**
 * Sets or changes the password of the person signed in with `actor`'s own
 * Session, then ends their other Sessions. Every step can run again, so the
 * same request finishes a change that stopped part way.
 */
export async function changePassword(
  services: Pick<AuthServices, "auth" | "db" | "pool" | "sessions">,
  input: PasswordChangeInput,
): Promise<PasswordChangeResult> {
  // Guests and agents act through synthetic handles, never through a Session of the person's own.
  const sessionId = currentAuthSessionIdOf(input.actor);
  if (!sessionId || input.actor.agentGrant) return refused("session_required");
  if (!input.newPassword) return refused("new_password_required");

  const { userId } = input.actor;
  const { recentlyAuthenticated } = resolveRecentAuthenticationStatus(input.actor, {
    maxAgeMinutes: PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES,
  });
  const stored = await readPasswordCredentialForChange(services.db, userId, PASSWORD_CHANGE_RETRY_WINDOW_MINUTES);
  const isStored = async (password: string) =>
    stored !== null && (await services.auth.verifyPassword(password, stored.secret_hash)).valid;

  let alreadyChanged = false;
  if (!stored) {
    if (!recentlyAuthenticated) return refused("recent_sign_in_required");
  } else if (input.currentPassword === null) {
    if (!recentlyAuthenticated) return refused("current_password_required");
  } else if (!(await isStored(input.currentPassword))) {
    alreadyChanged = stored.recently_written && (await isStored(input.newPassword));
    if (!alreadyChanged) return refused("current_password_incorrect");
  } else if (input.currentPassword === input.newPassword) {
    return refused("new_password_unchanged");
  }

  const credentialId = stored?.credential_id ?? createId("crd");
  if (!alreadyChanged) {
    const secretHash = await services.auth.hashPassword(input.newPassword);
    const replaced = await withPgTransaction(services.pool, (db) =>
      replacePasswordCredential(db, { userId, verifiedHash: stored?.secret_hash ?? null, credentialId, secretHash }),
    );
    if (!replaced) return refused("password_change_conflict");
  }

  // Only after the new password is committed: a sign-in with the old one that
  // finished before then is found here, and a later one refuses itself.
  await consumeAccountSelectionTokensForUser(services.db, userId);
  const endedSessionCount = await endOtherSessions(services, { userId, sessionId, context: input.context });
  const credential = await input.identity.enablePasswordCredential({ userId, credentialId });
  return { kind: "changed", endedSessionCount, credential };
}

function refused(code: PasswordChangeRefusal): PasswordChangeResult {
  return { kind: "refused", code };
}

/** Tries every Session before failing, so one that cannot end does not keep the rest signed in. */
async function endOtherSessions(
  services: Pick<AuthServices, "db" | "sessions">,
  params: Readonly<{ userId: string; sessionId: string; context: EventStoreContext }>,
) {
  const sessionIds = await listOtherLiveSessionIds(services.db, {
    userId: params.userId,
    keepSessionId: params.sessionId,
  });
  const failures: unknown[] = [];
  for (const sessionId of sessionIds) {
    try {
      await revokeSession(services, { sessionId, context: params.context });
    } catch (error) {
      // It expired in the meantime, so it signs nobody in.
      if (!(error instanceof SessionRefusalError && error.code === "not-active")) failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return sessionIds.length;
}
