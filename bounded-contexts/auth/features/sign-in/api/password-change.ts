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
  confirmPasswordCredential,
  getPasswordCredentialByUserId,
  isEndedByFirstProof,
  readPasswordCredentialForChange,
  replacePasswordCredential,
  requireLiveSession,
  stopOtherSignIns,
} from "../../../support/auth-support/store";
import type { AuthServices } from "../../../support/runtime-support/services";
import { endOtherSignIns } from "./other-sign-ins";
import { readMethodAddition } from "./switched-off-methods";
import { passwordWeakness, type PasswordWeakness } from "../domain/password-strength";
import { enqueueSignInMethodChanged } from "./sign-in-method-notice";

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
  | "password_change_conflict"
  | PasswordWeakness;

export type PasswordChangeResult =
  | Readonly<{ kind: "refused"; code: PasswordChangeRefusal }>
  | Readonly<{ kind: "changed"; endedSessionCount: number; credential: unknown }>;

type PasswordChangeInput = Readonly<{
  actor: ResolvedActor;
  /** Null when the person left it out, which only a recent sign-in allows. */
  currentPassword: string | null;
  newPassword: string;
  /** Where the Security page is, for the email that tells them. */
  pageOrigin: string;
  context: EventStoreContext;
  identity: Pick<IdentityAuthMutationClient, "enablePasswordCredential" | "readContactProof">;
}>;

/**
 * Sets or changes the password of the person signed in with `actor`'s own
 * Session, then ends their other Sessions. Every step can run again, so the
 * same request finishes a change that stopped part way. Throws
 * `SessionEndedError` when that Session is no longer signed in.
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
    const weakness = passwordWeakness(input.newPassword);
    if (weakness) return refused(weakness);
  }
  const addition = await readMethodAddition(services, input.identity, { userId, sessionId, method: "password" });
  if (addition === "refused") return refused("recent_sign_in_required");
  const secretHash = alreadyChanged ? null : await services.auth.hashPassword(input.newPassword);
  const verifiedHash = stored?.secret_hash ?? null;
  const replaced = await withPgTransaction(
    services.pool,
    async (db) => {
      await requireLiveSession(db, { userId, sessionId });
      if (secretHash !== null) {
        const signedInAt = input.actor.authenticatedAt ?? null;
        if (!(await replacePasswordCredential(db, { userId, verifiedHash, credentialId, secretHash, signedInAt })))
          return false;
        const change = stored ? "password-changed" : "password-set";
        await enqueueSignInMethodChanged(db, { userId, change, pageOrigin: input.pageOrigin, context: input.context });
      }
      await stopOtherSignIns(db, { userId, sessionId });
      return true;
    },
    // Each statement sees what the change or the first proof it waited for committed.
    { isolationLevel: "read committed" },
  );
  if (!replaced) return refused("password_change_conflict");

  const endedSessionCount = await endOtherSignIns(services, { userId, sessionId, context: input.context });
  const credential = await input.identity.enablePasswordCredential({
    userId,
    credentialId,
    ...(addition === "turns-on" ? { addedWhileSignedIn: true } : {}),
  });
  return { kind: "changed", endedSessionCount, credential };
}

function refused(code: PasswordChangeRefusal): PasswordChangeResult {
  return { kind: "refused", code };
}

/**
 * Puts the password a first proof set aside back in use, for the person signed
 * in with `actor`'s own Session who still knows it. Nothing else changes.
 * Throws `SessionEndedError` when that Session is no longer signed in.
 */
export async function confirmPassword(
  services: Pick<AuthServices, "auth" | "db" | "pool">,
  input: Readonly<{ actor: ResolvedActor; password: string }>,
): Promise<"confirmed" | "session_required" | "current_password_incorrect"> {
  const sessionId = currentAuthSessionIdOf(input.actor);
  if (!sessionId || input.actor.agentGrant) return "session_required";
  const { userId } = input.actor;
  const stored = await getPasswordCredentialByUserId(services.db, userId);
  if (!(await services.auth.verifyPassword(input.password, stored?.secret_hash ?? null)).valid || !stored) {
    return "current_password_incorrect";
  }
  if (!stored.set_aside_at) return "confirmed";
  const confirmed = await withPgTransaction(
    services.pool,
    async (db) => {
      await requireLiveSession(db, { userId, sessionId });
      return (
        !(await isEndedByFirstProof(db, userId, input.actor.authenticatedAt ?? null)) &&
        (await confirmPasswordCredential(db, { userId, verifiedHash: stored.secret_hash }))
      );
    },
    { isolationLevel: "read committed" },
  );
  return confirmed ? "confirmed" : "session_required";
}
