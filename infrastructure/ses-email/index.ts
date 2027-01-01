import { createVerify } from "node:crypto";
import {
  SendEmailCommand,
  SESv2Client,
  type SendEmailCommandInput,
  type SESv2ClientConfig,
} from "@aws-sdk/client-sesv2";
import type {
  SentTransactionalEmailReceipt,
  TransactionalEmailGateway,
  TransactionalEmailMessage,
  TransactionalEmailTemplateRenderer,
} from "@chase-sets/outbound-messaging";
import type {
  EmailProviderWebhookEvent,
  EmailWebhookGateway,
  EmailNotificationChannel,
  NotificationChannelAdapter,
  NotificationDelivery,
  SentNotificationReceipt,
} from "@chase-sets/outbound-messaging";
import {
  ProviderAdapterError,
  ProviderWebhookError,
  providerFailureCategoryFromHttpStatus,
  providerFailureCategoryFromText,
  type ProviderWebhookFailureClass,
} from "@chase-sets/http/provider-errors";

export type SesEmailGatewayOptions = Readonly<{
  fromEmail: string;
  fromName?: string | null;
  configurationSetName?: string | null;
  sourceArn?: string | null;
  maxAttempts?: number;
  templateRenderer: TransactionalEmailTemplateRenderer;
  /** With `once` the request may reach SES at most one time, whatever becomes of it. */
  sendRequest: (input: SesSendEmailRequest, options?: Readonly<{ once?: boolean }>) => Promise<SesSendEmailResponse>;
  onAttempt?: (event: { messageType: string; attempt: number; correlationId: string }) => void;
  onResult?: (event: { messageType: string; success: boolean; error?: string | null }) => void;
  now?: () => Date;
}>;

export type SesSendRequestOptions = Readonly<{
  region: string;
  clientConfig?: Omit<SESv2ClientConfig, "region">;
  client?: Pick<SESv2Client, "send">;
}>;

export type SesSendEmailRequest = Readonly<{
  FromEmailAddress: string;
  Destination: Readonly<{
    ToAddresses: readonly string[];
    CcAddresses?: readonly string[];
    BccAddresses?: readonly string[];
  }>;
  Content: Readonly<{
    Simple: Readonly<{
      Subject: Readonly<{ Data: string; Charset: "UTF-8" }>;
      Body: Readonly<{
        Html: Readonly<{ Data: string; Charset: "UTF-8" }>;
        Text: Readonly<{ Data: string; Charset: "UTF-8" }>;
      }>;
      Headers: readonly Readonly<{ Name: string; Value: string }>[];
    }>;
  }>;
  ConfigurationSetName?: string;
  FromEmailAddressIdentityArn?: string;
  EmailTags: readonly Readonly<{ Name: string; Value: string }>[];
}>;

export type SesSendEmailResponse = Readonly<{ MessageId: string }>;

export type SesNotificationEvent = Readonly<{
  messageId: string;
  eventType: "Delivery" | "Bounce" | "Complaint";
  occurredAt: string;
  recipients: readonly string[];
}>;

export type SesEmailWebhookGatewayOptions = Readonly<{
  requireSnsSignature?: boolean;
  fetchCertificate?: (url: string) => Promise<string>;
  confirmSubscription?: (url: string) => Promise<void>;
  /** The one SNS topic our email events come from. */
  topicArn?: string | null;
  onTopic?: (notice: SesEmailTopicNotice) => void;
  now?: () => Date;
}>;

/** Something an operator should see: the topic to configure while none is, or a topic that was refused. */
export type SesEmailTopicNotice =
  | Readonly<{ outcome: "unconfigured"; topicArn: string }>
  | Readonly<{ outcome: "refused"; topicArn: string | null }>;

const snsRequestTimeoutMs = 5_000;
const maxCertificateBytes = 64 * 1024;
const certificateKeptMs = 24 * 60 * 60 * 1000;
const maxKeptCertificates = 4;
const maxCertificateRequests = 4;
const maxReportedTopics = 20;
const refusedTopicReportIntervalMs = 60 * 60 * 1000;

export function isSnsTopicArn(value: unknown): value is string {
  return (
    typeof value === "string" && /^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}(\.fifo)?$/.test(value)
  );
}

type SesNotificationEnvelope = Readonly<{
  Message?: unknown;
  eventType?: unknown;
  mail?: Readonly<{
    messageId?: unknown;
    timestamp?: unknown;
    destination?: unknown;
  }>;
  delivery?: SesEventDetails;
  bounce?: SesEventDetails;
  complaint?: SesEventDetails;
}>;

type SesEventDetails = Readonly<{ timestamp?: unknown }>;

type SnsNotificationEnvelope = Readonly<{
  Message?: unknown;
  MessageId?: unknown;
  Signature?: unknown;
  SignatureVersion?: unknown;
  SigningCertURL?: unknown;
  Subject?: unknown;
  SubscribeURL?: unknown;
  Timestamp?: unknown;
  Token?: unknown;
  TopicArn?: unknown;
  Type?: unknown;
}>;

function normalizeOptional(value?: string | null) {
  const n = value?.trim() ?? "";
  return n.length > 0 ? n : null;
}

function mapError(error: unknown) {
  if (error instanceof ProviderAdapterError) return error;
  const message = error instanceof Error ? error.message : "SES send failed.";
  return new ProviderAdapterError(
    providerFailureCategoryFromText(message, providerFailureCategoryFromHttpStatus(502)),
    message,
    502,
  );
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createSesSendRequest(options: SesSendRequestOptions) {
  const clientFor = (own: SESv2ClientConfig) =>
    options.client ?? new SESv2Client({ ...options.clientConfig, ...own, region: options.region });
  const client = clientFor({});
  // The client tries a failed request again by itself, and only a client of its own can be told not to.
  const singleAttemptClient = clientFor({ maxAttempts: 1 });

  return async (
    input: SesSendEmailRequest,
    { once = false }: Readonly<{ once?: boolean }> = {},
  ): Promise<SesSendEmailResponse> => {
    const response = await (once ? singleAttemptClient : client).send(
      new SendEmailCommand(toAwsSendEmailCommandInput(input)),
    );
    if (!response.MessageId) {
      throw new Error("SES did not return a message id.");
    }

    return { MessageId: response.MessageId };
  };
}

function toAwsSendEmailCommandInput(input: SesSendEmailRequest): SendEmailCommandInput {
  return {
    FromEmailAddress: input.FromEmailAddress,
    Destination: {
      ToAddresses: [...input.Destination.ToAddresses],
      ...(input.Destination.CcAddresses ? { CcAddresses: [...input.Destination.CcAddresses] } : {}),
      ...(input.Destination.BccAddresses ? { BccAddresses: [...input.Destination.BccAddresses] } : {}),
    },
    Content: {
      Simple: {
        Subject: { ...input.Content.Simple.Subject },
        Body: {
          Html: { ...input.Content.Simple.Body.Html },
          Text: { ...input.Content.Simple.Body.Text },
        },
        Headers: input.Content.Simple.Headers.map((header) => ({ ...header })),
      },
    },
    EmailTags: input.EmailTags.map((tag) => ({ ...tag })),
    ...(input.ConfigurationSetName ? { ConfigurationSetName: input.ConfigurationSetName } : {}),
    ...(input.FromEmailAddressIdentityArn ? { FromEmailAddressIdentityArn: input.FromEmailAddressIdentityArn } : {}),
  };
}

export function parseSesNotificationEvent(rawBody: string): SesNotificationEvent | null {
  return readSesNotificationEvent(readJsonObject(rawBody));
}

function readSesNotificationEvent(body: SesNotificationEnvelope): SesNotificationEvent | null {
  const message = (typeof body.Message === "string" ? readJsonObject(body.Message) : body) as SesNotificationEnvelope;
  const eventType = typeof message.eventType === "string" ? message.eventType : "";
  if (!["Delivery", "Bounce", "Complaint"].includes(eventType)) return null;
  const messageId = typeof message.mail?.messageId === "string" ? message.mail.messageId.trim() : "";
  if (!messageId) return null;
  const destination = Array.isArray(message.mail?.destination) ? message.mail.destination : [];
  const recipients = destination.filter((v): v is string => typeof v === "string");
  // One email can bounce or be delivered more than once, so its own time comes before the time the email was sent.
  const details = { Delivery: message.delivery, Bounce: message.bounce, Complaint: message.complaint }[
    eventType as SesNotificationEvent["eventType"]
  ];
  return {
    messageId,
    eventType: eventType as SesNotificationEvent["eventType"],
    occurredAt: [details?.timestamp, message.mail?.timestamp].find(isReadableTime) ?? new Date().toISOString(),
    recipients,
  };
}

function isReadableTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function createSesEmailWebhookGateway(options: SesEmailWebhookGatewayOptions = {}): EmailWebhookGateway {
  const now = options.now ?? (() => new Date());
  const requireSnsSignature = options.requireSnsSignature ?? true;
  const signingCertificates = createSigningCertificates(options.fetchCertificate ?? fetchSnsSigningCertificate, now);
  const confirmSubscription = options.confirmSubscription ?? confirmSnsSubscription;
  const topics = createTopicCheck(options, now);

  return {
    async processEmailWebhook(input) {
      const envelope = readJsonObject(input.rawBody) as SnsNotificationEnvelope;
      if (requireSnsSignature) {
        if (!isSnsNotificationEnvelope(envelope)) {
          throw refusedNotice(
            "schema-mismatch",
            "SES email webhooks must be delivered through a signed SNS notification.",
          );
        }
        topics.refuseOthers(envelope.TopicArn);
        await verifySnsNotificationEnvelope(envelope, signingCertificates);
        topics.reportUnconfigured(envelope.TopicArn);

        if (envelope.Type === "SubscriptionConfirmation") {
          const subscribeUrl = assertSnsString(envelope.SubscribeURL, "SubscribeURL");
          assertTrustedSnsSubscribeUrl(subscribeUrl);
          await confirmSubscription(subscribeUrl);
          return null;
        }
      }

      const event = readSesNotificationEvent(envelope);
      if (!event) {
        return null;
      }

      const eventKind = mapSesEventKind(event.eventType);

      return {
        providerEventId: `amazon-ses:${event.messageId}:${eventKind}:${event.occurredAt}`,
        providerName: "amazon-ses",
        eventKind,
        providerMessageId: event.messageId,
        recipients: event.recipients,
        occurredAt: event.occurredAt,
        receivedAt: now().toISOString(),
      } satisfies EmailProviderWebhookEvent;
    },
  };
}

/** A notice that sending again cannot make usable. Every other error is ours, and the notice is worth sending again. */
function refusedNotice(failureClass: ProviderWebhookFailureClass, message: string) {
  return new ProviderWebhookError(failureClass, message, null, null, false);
}

function readJsonObject(value: string): Readonly<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw refusedNotice("schema-mismatch", "The email notice is not a JSON object.");
  }
  return parsed as Readonly<Record<string, unknown>>;
}

function createTopicCheck(options: SesEmailWebhookGatewayOptions, now: () => Date) {
  const expected = normalizeOptional(options.topicArn);
  const reportedTopics = new Set<string>();
  let lastRefusalReportedAt: number | null = null;

  return {
    refuseOthers(topicArn: unknown) {
      if (!expected || topicArn === expected) return;
      const at = now().getTime();
      if (lastRefusalReportedAt === null || at - lastRefusalReportedAt >= refusedTopicReportIntervalMs) {
        lastRefusalReportedAt = at;
        options.onTopic?.({ outcome: "refused", topicArn: isSnsTopicArn(topicArn) ? topicArn : null });
      }
      throw refusedNotice("schema-mismatch", "The email notice did not come from the configured SNS topic.");
    },
    reportUnconfigured(topicArn: unknown) {
      if (expected || !isSnsTopicArn(topicArn) || reportedTopics.has(topicArn)) return;
      if (reportedTopics.size >= maxReportedTopics) return;
      reportedTopics.add(topicArn);
      options.onTopic?.({ outcome: "unconfigured", topicArn });
    },
  };
}

/** Certificates that verified a notice in the last day. One that verified nothing is never kept. */
function createSigningCertificates(fetchCertificate: (url: string) => Promise<string>, now: () => Date) {
  const kept = new Map<string, Readonly<{ certificate: string; until: number }>>();
  const asked = new Map<string, Promise<string>>();
  return {
    async read(url: string) {
      const found = kept.get(url);
      if (found && found.until > now().getTime()) return found.certificate;
      kept.delete(url);
      const waiting = asked.get(url);
      if (waiting) return waiting;
      // Answered as our failure, so SNS sends the notice again.
      if (asked.size >= maxCertificateRequests) throw new Error("Too many SNS signing certificates are being fetched.");
      const request = fetchCertificate(url).finally(() => asked.delete(url));
      asked.set(url, request);
      return request;
    },
    keep(url: string, certificate: string) {
      if (kept.has(url)) return;
      const oldest = kept.size >= maxKeptCertificates ? kept.keys().next().value : undefined;
      if (oldest !== undefined) kept.delete(oldest);
      kept.set(url, { certificate, until: now().getTime() + certificateKeptMs });
    },
  };
}

async function verifySnsNotificationEnvelope(
  envelope: SnsNotificationEnvelope,
  signingCertificates: ReturnType<typeof createSigningCertificates>,
) {
  const signingCertUrl = assertSnsString(envelope.SigningCertURL, "SigningCertURL");
  assertTrustedSnsSigningCertUrl(signingCertUrl);
  const algorithm = snsSignatureAlgorithm(assertSnsString(envelope.SignatureVersion, "SignatureVersion"));
  const signature = assertSnsString(envelope.Signature, "Signature");
  const verifier = createVerify(algorithm);
  verifier.update(buildSnsStringToSign(envelope));
  verifier.end();

  const certificate = await signingCertificates.read(signingCertUrl);
  if (!verifier.verify(certificate, signature, "base64")) {
    throw refusedNotice("signature-invalid", "SNS notification signature verification failed.");
  }
  signingCertificates.keep(signingCertUrl, certificate);
}

function isSnsNotificationEnvelope(envelope: SnsNotificationEnvelope) {
  return typeof envelope.Type === "string" && typeof envelope.Message === "string";
}

function snsSignatureAlgorithm(version: string) {
  if (version === "1") {
    return "RSA-SHA1";
  }
  if (version === "2") {
    return "RSA-SHA256";
  }

  throw refusedNotice("schema-mismatch", "The SNS signature version is not supported.");
}

function buildSnsStringToSign(envelope: SnsNotificationEnvelope) {
  const type = assertSnsString(envelope.Type, "Type");
  const fields =
    type === "Notification"
      ? [
          "Message",
          "MessageId",
          ...(typeof envelope.Subject === "string" ? ["Subject"] : []),
          "Timestamp",
          "TopicArn",
          "Type",
        ]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];

  return fields
    .map((field) => `${field}\n${assertSnsString(envelope[field as keyof SnsNotificationEnvelope], field)}\n`)
    .join("");
}

function assertSnsString(value: unknown, field: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw refusedNotice("schema-mismatch", `SNS notification field '${field}' is required.`);
  }

  return value;
}

const SNS_ORIGIN = String.raw`https://sns\.[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.amazonaws\.com(?:\.cn)?`;
const SNS_SIGNING_CERT_URL = new RegExp(`^${SNS_ORIGIN}/SimpleNotificationService-[0-9a-f]+\\.pem$`);
const SNS_SUBSCRIBE_URL = new RegExp(`^${SNS_ORIGIN}/\\?[^#\\s\\\\]+$`);

function assertTrustedSnsSigningCertUrl(value: string) {
  if (!SNS_SIGNING_CERT_URL.test(value)) {
    throw refusedNotice("schema-mismatch", "SNS notification signing certificate URL is not trusted.");
  }
}

function assertTrustedSnsSubscribeUrl(value: string) {
  const actions = SNS_SUBSCRIBE_URL.test(value) ? new URL(value).searchParams.getAll("Action") : [];
  if (actions.length !== 1 || actions[0] !== "ConfirmSubscription") {
    throw refusedNotice("schema-mismatch", "SNS subscription confirmation URL is not trusted.");
  }
}

/** SNS waits about 15 seconds for our answer, so what we ask AWS for meanwhile has to end sooner. */
function askSns(url: string) {
  return fetch(url, { redirect: "error", signal: AbortSignal.timeout(snsRequestTimeoutMs) });
}

async function fetchSnsSigningCertificate(url: string) {
  const response = await askSns(url);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`SNS signing certificate fetch failed with status ${response.status}.`);
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxCertificateBytes) {
      throw new Error("SNS signing certificate is larger than a certificate can be.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function confirmSnsSubscription(url: string) {
  const response = await askSns(url);
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`SNS subscription confirmation failed with status ${response.status}.`);
  }
}

function mapSesEventKind(eventType: SesNotificationEvent["eventType"]): EmailProviderWebhookEvent["eventKind"] {
  switch (eventType) {
    case "Delivery":
      return "delivery";
    case "Bounce":
      return "bounce";
    case "Complaint":
      return "complaint";
  }
}

export function createSesTransactionalEmailGateway(options: SesEmailGatewayOptions): TransactionalEmailGateway {
  const now = options.now ?? (() => new Date());
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const fromEmailAddress = formatSesFromEmailAddress(options.fromEmail, options.fromName);

  return {
    async sendTransactionalEmail(message: TransactionalEmailMessage): Promise<SentTransactionalEmailReceipt> {
      const configurationSetName = normalizeOptional(options.configurationSetName);
      const sourceArn = normalizeOptional(options.sourceArn);
      const rendered = options.templateRenderer.render(message);
      const toAddresses = message.to.map((item) => item.email);
      const ccAddresses = message.cc?.map((item) => item.email);
      const bccAddresses = message.bcc?.map((item) => item.email);

      const input: SesSendEmailRequest = {
        FromEmailAddress: fromEmailAddress,
        Destination: {
          ToAddresses: toAddresses,
          ...(ccAddresses && ccAddresses.length > 0 ? { CcAddresses: ccAddresses } : {}),
          ...(bccAddresses && bccAddresses.length > 0 ? { BccAddresses: bccAddresses } : {}),
        },
        Content: {
          Simple: {
            Subject: { Data: rendered.subject, Charset: "UTF-8" },
            Body: {
              Html: { Data: rendered.htmlBody, Charset: "UTF-8" },
              Text: { Data: rendered.textBody, Charset: "UTF-8" },
            },
            Headers: [
              { Name: "X-ChaseSets-Message-Type", Value: message.messageType },
              { Name: "X-ChaseSets-Template-Id", Value: message.templateId },
              { Name: "X-ChaseSets-Template-Version", Value: String(message.templateVersion) },
              { Name: "X-ChaseSets-Idempotency-Key", Value: message.idempotencyKey },
              { Name: "X-ChaseSets-Correlation-Id", Value: message.correlationId },
              // One-click unsubscribe (RFC 8058).
              ...(rendered.unsubscribeUrl
                ? [
                    { Name: "List-Unsubscribe", Value: `<${rendered.unsubscribeUrl}>` },
                    { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
                  ]
                : []),
            ],
          },
        },
        EmailTags: [
          { Name: "message_type", Value: message.messageType },
          { Name: "template_id", Value: message.templateId },
          { Name: "criticality", Value: message.criticality },
        ],
        ...(configurationSetName ? { ConfigurationSetName: configurationSetName } : {}),
        ...(sourceArn ? { FromEmailAddressIdentityArn: sourceArn } : {}),
      };

      // Its reader can stop commercial email at any time, and whether they did is asked only before this call. So
      // it gets one request, and the outbox asks again before the next.
      const once = rendered.unsubscribeUrl !== undefined;
      const attempts = once ? 1 : maxAttempts;
      let attempt = 0;
      let lastError: ProviderAdapterError | null = null;
      while (attempt < attempts) {
        attempt += 1;
        options.onAttempt?.({ messageType: message.messageType, attempt, correlationId: message.correlationId });
        try {
          const response = await (once ? options.sendRequest(input, { once }) : options.sendRequest(input));
          options.onResult?.({ messageType: message.messageType, success: true });
          return {
            providerName: "amazon-ses",
            providerMessageId: response.MessageId,
            acceptedAt: now().toISOString(),
            attemptCount: attempt,
          };
        } catch (error) {
          lastError = mapError(error);
          options.onResult?.({ messageType: message.messageType, success: false, error: lastError.message });
          if (attempt >= attempts) throw lastError;
          await sleep(attempt * 25);
        }
      }

      throw lastError ?? mapError(new Error("SES send failed."));
    },
  };
}

function formatSesFromEmailAddress(email: string, displayName?: string | null) {
  const normalizedEmail = email.trim();
  if (normalizedEmail.includes("<") && normalizedEmail.includes(">")) {
    return normalizedEmail;
  }

  const normalizedDisplayName = normalizeOptional(displayName) ?? "Chase Sets";
  return `${formatEmailDisplayName(normalizedDisplayName)} <${normalizedEmail}>`;
}

function formatEmailDisplayName(displayName: string) {
  if (/^[A-Za-z0-9 .'-]+$/.test(displayName)) {
    return displayName;
  }

  return `"${displayName.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function createSesEmailNotificationAdapter(options: SesEmailGatewayOptions): NotificationChannelAdapter {
  const gateway = createSesTransactionalEmailGateway(options);

  return {
    channel: "email",
    providerName: "amazon-ses",
    async sendNotificationChannel(delivery: NotificationDelivery): Promise<SentNotificationReceipt> {
      const channel = assertEmailChannel(delivery.channel);
      const receipt = await gateway.sendTransactionalEmail({
        messageType: delivery.message.messageType,
        criticality: delivery.message.criticality,
        to: channel.to,
        cc: channel.cc,
        bcc: channel.bcc,
        subject: channel.subject?.trim() || delivery.message.title,
        templateId: channel.templateId?.trim() || delivery.message.templateId,
        templateVersion: channel.templateVersion ?? delivery.message.templateVersion,
        locale: delivery.message.locale,
        templateData: {
          ...delivery.message.templateData,
          ...(channel.templateData ?? {}),
        },
        idempotencyKey: delivery.deliveryId,
        correlationId: delivery.message.correlationId,
        actor: delivery.message.actor,
      });

      return {
        channel: "email",
        providerName: receipt.providerName,
        providerMessageId: receipt.providerMessageId,
        acceptedAt: receipt.acceptedAt,
        attemptCount: receipt.attemptCount,
      };
    },
  };
}

function assertEmailChannel(channel: NotificationDelivery["channel"]): EmailNotificationChannel {
  if (channel.channel !== "email") {
    throw new Error(`SES email adapter cannot send '${channel.channel}'.`);
  }

  return channel as EmailNotificationChannel;
}
