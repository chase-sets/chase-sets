import type { NotificationMessage } from "@chase-sets/outbound-messaging";

export type SignInMethodChange = "password-set" | "password-changed" | "passkey-added" | "passkey-removed";

export type SignInMethodChangedNotificationIntentInput = Readonly<{
  change: SignInMethodChange;
  changedAt: Date;
  /** Every address to tell, each in an email of its own so that none shows another. */
  emails: readonly [string, ...string[]];
  securityLink: string;
  correlationId: string;
  idempotencyKey: string;
}>;

const WORDS: Readonly<Record<SignInMethodChange, Readonly<{ subject: string; event: string }>>> = {
  "password-set": {
    subject: "A password was added to your Chase Sets account",
    event: "A password was added to your account",
  },
  "password-changed": {
    subject: "Your Chase Sets password was changed",
    event: "Your password was changed",
  },
  "passkey-added": {
    subject: "A passkey was added to your Chase Sets account",
    event: "A passkey was added to your account",
  },
  "passkey-removed": {
    subject: "A passkey was removed from your Chase Sets account",
    event: "A passkey was removed from your account",
  },
};

const changeTime = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });

export function mapSignInMethodChangedToNotification(
  input: SignInMethodChangedNotificationIntentInput,
): NotificationMessage {
  const { subject, event } = WORDS[input.change];
  // Newer locale data puts a narrow no-break space before AM and PM.
  const headline = `${event} on ${changeTime.format(input.changedAt).replaceAll("\u202f", " ")} UTC.`;
  const templateData = { headline, securityLink: input.securityLink };
  const emailTo = (email: string) =>
    ({
      channel: "email",
      to: [{ email }],
      subject,
      templateId: "auth_sign_in_method_changed",
      templateVersion: 1,
      templateData,
    }) as const;
  const [first, ...others] = input.emails;

  return {
    messageType: "auth.sign-in-method.changed",
    criticality: "security",
    title: subject,
    body: headline,
    templateId: "auth_sign_in_method_changed",
    templateVersion: 1,
    locale: "en",
    templateData,
    channels: [emailTo(first), ...others.map(emailTo)],
    idempotencyKey: input.idempotencyKey,
    correlationId: input.correlationId,
    actor: {
      userId: null,
      accountId: null,
    },
  };
}
