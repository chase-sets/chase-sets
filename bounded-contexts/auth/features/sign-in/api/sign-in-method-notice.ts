import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import { createId } from "@chase-sets/primitives/typed-ids";
import { listSecurityNoticeEmails } from "../../../support/auth-support/store";
import {
  mapSignInMethodChangedToNotification,
  type SignInMethodChange,
} from "../integrations/notifications/notification-intents";

const SIGN_IN_METHOD_CHANGED_NOTIFICATION_PROJECTION = "auth-sign-in-method-changed-notification-intent";

/**
 * Emails a person that how they sign in changed. Call it in the transaction
 * that writes the change, so there is never one without the other, and only
 * for a write that changed something, so a repeated request sends no second
 * email. Somebody without an email address is not told.
 */
export async function enqueueSignInMethodChanged(
  db: PgQueryable,
  input: Readonly<{ userId: string; change: SignInMethodChange; pageOrigin: string; context: EventStoreContext }>,
) {
  const [first, ...others] = await listSecurityNoticeEmails(db, input.userId);
  if (!first) return;
  const noticeId = createId("cmd");
  const changedAt = new Date();
  await createPostgresNotificationOutbox({ db }).enqueueNotification({
    message: mapSignInMethodChangedToNotification({
      change: input.change,
      changedAt,
      emails: [first, ...others],
      securityLink: new URL("/account/security", input.pageOrigin).toString(),
      correlationId: input.context.trace?.traceId ?? noticeId,
      idempotencyKey: `auth:sign-in-method-changed:${noticeId}`,
    }),
    source: {
      sourceEventId: noticeId,
      sourceGlobalPosition: "0",
      projectionName: SIGN_IN_METHOD_CHANGED_NOTIFICATION_PROJECTION,
      occurredAt: changedAt.toISOString(),
    },
  });
}
