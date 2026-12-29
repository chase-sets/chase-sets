import { describe, expect, it } from "vitest";
import { mapSignInMethodChangedToNotification } from "./notification-intents";

const input = {
  changedAt: new Date("2026-12-29T05:12:30.000Z"),
  securityLink: "https://marketplace.chasesets.test/account/security",
  correlationId: "req_1",
  idempotencyKey: "auth:sign-in-method-changed:cmd_1",
};

describe("sign-in method notices", () => {
  it.each([
    ["password-set", "A password was added to your Chase Sets account", "A password was added to your account"],
    ["password-changed", "Your Chase Sets password was changed", "Your password was changed"],
    ["passkey-added", "A passkey was added to your Chase Sets account", "A passkey was added to your account"],
    [
      "passkey-removed",
      "A passkey was removed from your Chase Sets account",
      "A passkey was removed from your account",
    ],
  ] as const)("says what changed and when: %s", (change, subject, event) => {
    const message = mapSignInMethodChangedToNotification({ ...input, change, emails: ["owner@example.com"] });

    expect(message).toMatchObject({
      messageType: "auth.sign-in-method.changed",
      criticality: "security",
      title: subject,
      channels: [
        {
          channel: "email",
          to: [{ email: "owner@example.com" }],
          subject,
          templateId: "auth_sign_in_method_changed",
          templateData: {
            headline: `${event} on December 29, 2026 at 5:12 AM UTC.`,
            securityLink: input.securityLink,
          },
        },
      ],
    });
  });

  it("sends every address its own email, so none shows another", () => {
    const { channels } = mapSignInMethodChangedToNotification({
      ...input,
      change: "password-changed",
      emails: ["owner@example.com", "second@example.com"],
    });

    expect(channels.map((channel) => ("to" in channel ? channel.to : null))).toEqual([
      [{ email: "owner@example.com" }],
      [{ email: "second@example.com" }],
    ]);
  });
});
