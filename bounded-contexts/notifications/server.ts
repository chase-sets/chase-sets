export {
  createNotificationCenterApiClient,
  type NotificationCenterApiClientOptions,
  type NotificationCenterFeedItem,
  type NotificationCenterFeedResponse,
  type NotificationPreference,
} from "./client";

export type { NotificationsServices } from "./features/notification-center/api/services";

export {
  collectNotificationOutboxContextNames,
  createNotificationDispatchRunners,
} from "./support/runtime-support/worker-jobs";
export {
  createMobileMessageAdapters,
  createPlatformEmailNotificationAdapter,
  type MobileMessagingConfig,
  type NotificationEmailConfig,
} from "./support/runtime-support/worker-adapters";
export { platformEmailTemplateRenderer } from "./support/runtime-support/email-template-renderer";
