import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgPoolClient, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  ATTEMPT_MAX_EVENTS,
  ATTEMPT_STAGES,
  bindingDigest,
  foldAttempt,
  InvitationAttemptError,
  type AttemptBinding,
  type AttemptStage,
  type AttemptState,
} from "../domain/attempt";

export async function readAttempt(store: EventStore, attemptId: string, context: EventStoreContext) {
  return foldAttempt(
    await readCompleteStream(store, {
      streamId: `auth.invitation-acceptance-${attemptId}`,
      maxEvents: ATTEMPT_MAX_EVENTS,
    }),
    context.tenantId,
  );
}

export async function beginAttempt(
  store: EventStore,
  binding: AttemptBinding,
  context: EventStoreContext,
): Promise<AttemptState> {
  const digest = bindingDigest(binding);
  await store.appendToStream({
    streamId: `auth.invitation-acceptance-${binding.attemptId}`,
    expectedVersion: "no_stream",
    context,
    events: [{ eventType: "auth.invitation-acceptance.started", payload: binding as unknown as JsonObject }],
  });
  return { binding, digest, stage: null, version: 1, registrationStartedAt: null };
}

export async function checkpoint(
  store: EventStore,
  state: AttemptState,
  stage: AttemptStage,
  context: EventStoreContext,
): Promise<AttemptState> {
  if (ATTEMPT_STAGES[state.version - 1] !== stage) throw new InvitationAttemptError("invitation_attempt_ambiguous");
  const at = new Date().toISOString();
  await store.appendToStream({
    streamId: `auth.invitation-acceptance-${state.binding.attemptId}`,
    expectedVersion: state.version,
    context,
    events: [
      {
        eventType: "auth.invitation-acceptance.checkpoint",
        payload: { bindingDigest: state.digest, stage, at },
      },
    ],
  });
  return {
    ...state,
    stage,
    version: state.version + 1,
    registrationStartedAt: stage === "registration-started" ? at : state.registrationStartedAt,
  };
}

/**
 * Serializes one invitation's acceptance across API replicas with a session
 * advisory lock on a direct connection. The journey commits checkpoints and
 * waits on Identity between them, so it cannot run in one transaction, and a
 * session lock on a PgBouncer transaction pool would neither exclude nor
 * reliably unlock. Without the direct lock pool the attempt is refused.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12537
 */
export async function withInvitationAttemptLock<T>(
  locks: PgTransactionalPool | undefined,
  tenantId: string,
  invitationId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!locks) throw new InvitationAttemptError("invitation_attempt_ambiguous");
  const client: PgPoolClient = await locks.connect();
  let releaseError: unknown;
  const key = `auth:invitation-acceptance:${tenantId}:${invitationId}`;
  try {
    const result = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
      [key],
    );
    if (!result.rows[0]?.locked) throw new InvitationAttemptError("invitation_attempt_ambiguous");
    try {
      return await work();
    } finally {
      try {
        const unlocked = await client.query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
          [key],
        );
        if (unlocked.rows[0]?.unlocked !== true) throw new InvitationAttemptError("invitation_attempt_ambiguous");
      } catch (error) {
        releaseError = error;
        throw error;
      }
    }
  } finally {
    client.release(releaseError);
  }
}
