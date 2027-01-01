import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { NotificationOutbox, NotificationSendCheck } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { RateLimitRuleResolver } from "@chase-sets/http/rate-limit";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createPromoBarRuntime } from "../../features/promo-bar/api/runtime";
import { noopWaitlistAnalyticsRecorder, type WaitlistAnalyticsRecorder } from "../../features/waitlist/api/analytics";
import { createWaitlistRuntime } from "../../features/waitlist/api/runtime";
import { createWaitlistSendCheck } from "../../features/waitlist/integrations/transactional-email/waitlist-send-check";
import { publicSiteOrigin } from "./public-site-origin";
import { createPublicPolicyValuesRuntime, type PublicPolicySource } from "../../features/help/api/public-policy-values";

export type PublicPresenceHostPorts = Readonly<{
  notificationOutbox?: NotificationOutbox;
  waitlistAnalyticsRecorder?: WaitlistAnalyticsRecorder;
  rateLimitPolicyResolver?: RateLimitRuleResolver;
  publicPolicySources?: readonly PublicPolicySource[];
}>;

export type PublicPresenceServices = Readonly<{
  waitlist: ReturnType<typeof createWaitlistRuntime>;
  promoBar: ReturnType<typeof createPromoBarRuntime>;
  waitlistAnalyticsRecorder: WaitlistAnalyticsRecorder;
  notificationOutbox: NotificationOutbox;
  notificationSendCheck: NotificationSendCheck;
  /** The public site waitlist emails link to. */
  publicOrigin: string;
  rateLimitPolicyResolver?: RateLimitRuleResolver;
  publicPolicyValues: ReturnType<typeof createPublicPolicyValuesRuntime>;
  policies: PolicyRuntime;
  projectors: readonly ProjectionHandlerSet[];
  pool: PgTransactionalPool;
  db: PgQueryable;
}>;

export function createPublicPresenceServices(
  pool: PgTransactionalPool,
  ports: PublicPresenceHostPorts = {},
): PublicPresenceServices {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "public-presence" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const policies = createPolicyRuntime({ eventStore, db });
  const waitlistAnalyticsRecorder = ports.waitlistAnalyticsRecorder ?? noopWaitlistAnalyticsRecorder;
  const promoBar = createPromoBarRuntime(db);
  const publicOrigin = publicSiteOrigin();
  const waitlist = createWaitlistRuntime({
    eventStore,
    checkpointStore,
    db,
    notificationOutbox,
    policies,
    inTransaction: (work) =>
      withPgTransaction(pool, (client) =>
        work({
          db: client,
          eventStore: {
            readStream: (input) => eventStore.readStreamInTransaction(client, input),
            appendToStream: (input) => eventStore.appendToStreamInTransaction(client, input),
          },
        }),
      ),
    publicOrigin,
  });
  const publicPolicyValues = createPublicPolicyValuesRuntime(ports.publicPolicySources ?? []);

  return {
    waitlist,
    promoBar,
    waitlistAnalyticsRecorder,
    notificationOutbox,
    notificationSendCheck: createWaitlistSendCheck(db),
    publicOrigin,
    rateLimitPolicyResolver: ports.rateLimitPolicyResolver,
    publicPolicyValues,
    policies,
    projectors: [...waitlist.projectors, ...policies.projectors],
    pool,
    db,
  };
}
