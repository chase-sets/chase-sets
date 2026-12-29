import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  consumeAccountSelectionToken,
  consumeAccountSelectionTokensForUser,
  listOtherLiveSessionIds,
} from "../../../support/auth-support/store";
import {
  revokeSession,
  type AuthServices,
  type InteractiveAuthResult,
} from "../../../support/runtime-support/services";
import { SessionRefusalError } from "../../sessions/domain/domain";

/**
 * Ends every sign-in of a User but the Session `sessionId`, or every one from
 * before `startedBefore`: their unfinished Account selections and their live
 * Sessions. Returns how many Sessions.
 *
 * Call it only after the change to how they sign in is committed: a sign-in the
 * old way that finished before then is found here, and a later one ends itself.
 */
export async function endOtherSignIns(
  services: Pick<AuthServices, "db" | "sessions">,
  params: Readonly<{ userId: string; context: EventStoreContext }> &
    (Readonly<{ sessionId: string; startedBefore?: never }> | Readonly<{ startedBefore: Date; sessionId?: never }>),
): Promise<number> {
  await consumeAccountSelectionTokensForUser(services.db, params.userId, params.startedBefore);
  const sessionIds = await listOtherLiveSessionIds(services.db, {
    userId: params.userId,
    keepSessionId: params.sessionId,
    startedBefore: params.startedBefore,
  });
  // Tries every Session before failing, so one that cannot end does not keep the rest signed in.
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

/** Ends a sign-in that has just started, because what it was verified with no longer signs the person in. */
export async function endStartedSignIn(
  services: Pick<AuthServices, "auth" | "db" | "sessions">,
  started: InteractiveAuthResult,
  context: EventStoreContext,
) {
  if (started.type === "session-started") {
    await revokeSession(services, { sessionId: started.sessionId, context });
  } else {
    await consumeAccountSelectionToken(services.db, services.auth.hashSecret(started.selectionToken));
  }
}
