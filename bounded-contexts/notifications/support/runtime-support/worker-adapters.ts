import { createNoopNotificationAdapter, type NotificationChannelAdapter } from "@chase-sets/outbound-messaging";
import { createSesEmailNotificationAdapter, createSesSendRequest } from "@chase-sets/ses-email";
import { createLocalEmailCaptureNotificationAdapter } from "@chase-sets/local-email-capture";
import { createTwilioMessagingAdapter } from "@chase-sets/twilio-messaging";
import type { WorkerJobLogger } from "@chase-sets/platform-runtime/worker-jobs";
import { platformEmailTemplateRenderer } from "./email-template-renderer";

export type MobileMessagingConfig =
  | Readonly<{ kind: "noop" }>
  | Readonly<{
      kind: "twilio";
      accountSid: string;
      authToken: string;
      messagingServiceSid: string;
      apiBaseUrl?: string;
      statusCallbackBaseUrl?: string;
    }>;

export type NotificationEmailConfig = Readonly<{
  provider: "noop" | "amazon-ses" | "local-capture";
  ses: Readonly<{
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    fromEmail?: string;
    configurationSetName?: string;
    sourceArn?: string;
  }>;
  localCapture: Readonly<{
    filePath: string;
  }>;
}>;

export function createPlatformEmailNotificationAdapter(
  input: NotificationEmailConfig,
  logger: Pick<WorkerJobLogger, "info" | "warn">,
): NotificationChannelAdapter {
  if (input.provider === "local-capture") {
    return createLocalEmailCaptureNotificationAdapter({
      captureFilePath: input.localCapture.filePath,
      templateRenderer: platformEmailTemplateRenderer,
    });
  }

  if (input.provider !== "amazon-ses") {
    return createNoopNotificationAdapter("email");
  }

  const ses = requireCompleteSesConfig(input.ses);

  return createSesEmailNotificationAdapter({
    fromEmail: ses.fromEmail,
    configurationSetName: ses.configurationSetName,
    sourceArn: ses.sourceArn,
    templateRenderer: platformEmailTemplateRenderer,
    sendRequest: createSesSendRequest({
      region: ses.region,
      clientConfig: {
        credentials: {
          accessKeyId: ses.accessKeyId,
          secretAccessKey: ses.secretAccessKey,
        },
      },
    }),
    onAttempt: (event) => {
      logger.info("Email notification send attempted.", {
        type: "notification.email.send.attempt",
        provider: "amazon-ses",
        messageType: event.messageType,
        attempt: event.attempt,
        correlationId: event.correlationId,
      });
    },
    onResult: (event) => {
      const payload = {
        type: "notification.email.send.result",
        provider: "amazon-ses",
        messageType: event.messageType,
        success: event.success,
        ...(event.error ? { error: event.error } : {}),
      };
      if (event.success) {
        logger.info("Email notification send accepted.", payload);
      } else {
        logger.warn("Email notification send failed.", payload);
      }
    },
  });
}

function requireCompleteSesConfig(ses: NotificationEmailConfig["ses"]) {
  const { region, accessKeyId, secretAccessKey, fromEmail, configurationSetName, sourceArn } = ses;
  if (!region || !accessKeyId || !secretAccessKey || !fromEmail || !configurationSetName || !sourceArn) {
    throw new Error("Complete SES configuration is required when Amazon SES email is enabled.");
  }

  return {
    region,
    accessKeyId,
    secretAccessKey,
    fromEmail,
    configurationSetName,
    sourceArn,
  };
}

export function createMobileMessageAdapters(
  mobileMessaging: MobileMessagingConfig,
): readonly NotificationChannelAdapter[] {
  const mobileMessageAdapters: readonly NotificationChannelAdapter[] =
    mobileMessaging.kind === "twilio"
      ? [
          createTwilioMessagingAdapter({
            accountSid: mobileMessaging.accountSid,
            authToken: mobileMessaging.authToken,
            messagingServiceSid: mobileMessaging.messagingServiceSid,
            channel: "sms",
            apiBaseUrl: mobileMessaging.apiBaseUrl,
            statusCallbackBaseUrl: mobileMessaging.statusCallbackBaseUrl,
          }),
          createTwilioMessagingAdapter({
            accountSid: mobileMessaging.accountSid,
            authToken: mobileMessaging.authToken,
            messagingServiceSid: mobileMessaging.messagingServiceSid,
            channel: "rcs",
            apiBaseUrl: mobileMessaging.apiBaseUrl,
            statusCallbackBaseUrl: mobileMessaging.statusCallbackBaseUrl,
          }),
        ]
      : [createNoopNotificationAdapter("sms"), createNoopNotificationAdapter("rcs")];

  return mobileMessageAdapters;
}
