import { describe, expect, it, vi } from "vitest";
import type {
  EmailNotificationChannel,
  NotificationMessage,
  TransactionalEmailMessage,
} from "@chase-sets/outbound-messaging";
import { createSesEmailNotificationAdapter, type SesSendEmailRequest } from "@chase-sets/ses-email";
import { module as notificationsModule } from "@chase-sets/notifications";
import { parseGlobalPosition } from "@chase-sets/event-core/storage";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import type { OrderingOrderCancelledPayload } from "@chase-sets/event-core/public-event-payloads";
import { platformEmailTemplateRenderer } from "@chase-sets/notifications/server";

const footer = {
  unsubscribeLink: `https://chasesets.com/unsubscribe?key=${"ab".repeat(32)}`,
  postalAddress: "1 Example Street, Testville",
};
const commercialTemplates = [
  "waitlist_nurture_welcome",
  "waitlist_nurture_fee_lock",
  "waitlist_nurture_open_offers",
  "waitlist_nurture_wave_approaching",
  "waitlist_nurture_wave_admitted",
  "waitlist_beta_invitation",
];

describe("platform email template renderer", () => {
  it.each(commercialTemplates)("ends %s with a way to stop it and our postal address, or refuses it", (templateId) => {
    const render = (templateData: TransactionalEmailMessage["templateData"]) =>
      platformEmailTemplateRenderer.render(message({ subject: "News", templateId, templateData }));
    const rendered = render({ headline: "News.", ...footer });
    expect(rendered.textBody.split("\n").slice(-5)).toEqual([
      "Stop news and invitations from the waitlist:",
      footer.unsubscribeLink,
      footer.postalAddress,
      "",
      "Chase Sets",
    ]);
    expect(rendered.htmlBody).toContain(`<a href="${footer.unsubscribeLink}"`);
    expect(rendered.htmlBody).toContain(footer.postalAddress);
    expect(rendered.unsubscribeUrl).toBe(footer.unsubscribeLink);
    expect(rendered.textBody).not.toContain("unsubscribeLink:");

    const refusal = "A waitlist email needs its unsubscribe link and our postal address.";
    expect(() => render({ headline: "News." })).toThrow(refusal);
    expect(() => render({ headline: "News.", ...footer, unsubscribeLink: "" })).toThrow(refusal);
    expect(() => render({ headline: "News.", ...footer, postalAddress: null })).toThrow(refusal);
  });

  it("offers no unsubscribe on an email that is not news", () => {
    for (const templateId of ["waitlist_signup_confirmation", "order_confirmed", "auth_magic_link"]) {
      const rendered = platformEmailTemplateRenderer.render(
        message({ subject: "Yours", templateId, templateData: footer }),
      );
      expect(rendered).not.toHaveProperty("unsubscribeUrl");
      expect(rendered.textBody).not.toContain("Stop news");
    }
  });

  it("sends one-click unsubscribe headers with news", async () => {
    const requests: SesSendEmailRequest[] = [];
    const adapter = createSesEmailNotificationAdapter({
      fromEmail: "synthetic-sender@example.test",
      templateRenderer: platformEmailTemplateRenderer,
      sendRequest: async (request) => {
        requests.push(request);
        return { MessageId: "synthetic_message" };
      },
    });
    for (const templateId of ["waitlist_nurture_welcome", "order_confirmed"]) {
      const channel: EmailNotificationChannel = {
        channel: "email",
        to: [{ email: "collector@example.com" }],
        subject: "News",
      };
      const mapped = {
        ...message({ subject: "News", templateId, templateData: { headline: "News.", ...footer } }),
        title: "News",
        body: "News",
        channels: [channel],
      } as unknown as NotificationMessage;
      await adapter.sendNotificationChannel({ deliveryId: "synthetic_delivery", message: mapped, channel });
    }
    const named = requests.map(({ Content }) =>
      Content.Simple.Headers.filter(({ Name }) => Name.startsWith("List-")).map(({ Name, Value }) => [Name, Value]),
    );
    expect(named).toEqual([
      [
        ["List-Unsubscribe", `<${footer.unsubscribeLink}>`],
        ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"],
      ],
      [],
    ]);
  });

  it.each([
    "waitlist_nurture_welcome",
    "waitlist_nurture_fee_lock",
    "waitlist_nurture_open_offers",
    "waitlist_nurture_wave_approaching",
    "waitlist_nurture_wave_admitted",
  ])("renders %s with its tracked content and referral links", (templateId) => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Your Chase Sets update",
        templateId,
        templateData: {
          ...footer,
          headline: "A plain-language update.",
          intro: "The useful detail comes first.",
          detailsLink:
            "https://chasesets.com/sales-fees?utm_source=waitlist_email&utm_medium=email&utm_campaign=waitlist_nurture",
          referralLink:
            "https://chasesets.com/?ref=wls_collector&utm_source=referral&utm_medium=waitlist_email&utm_campaign=waitlist_nurture",
        },
      }),
    );

    expect(rendered.textBody).toContain("A plain-language update.");
    expect(rendered.textBody).toContain("Open the next step:");
    expect(rendered.textBody).toContain("Your referral link:");
    expect(rendered.textBody).toContain("utm_campaign=waitlist_nurture");
    expect(rendered.htmlBody).toContain("utm_source=waitlist_email");
    expect(rendered.textBody).not.toContain("A Chase Sets account update is available.");
  });

  it("renders the welcome offer, Discord, referral, and admission preference links explicitly", () => {
    const welcome = platformEmailTemplateRenderer.render(
      message({
        subject: "Welcome to Chase Sets early access",
        templateId: "waitlist_nurture_welcome",
        templateData: {
          ...footer,
          foundersTermsLink: "https://chasesets.com/founders?utm_source=waitlist_email",
          discordInviteLink: "https://chasesets.com/welcome?utm_content=discord_invite_welcome",
          referralLink: "https://chasesets.com/?ref=wls_test&utm_medium=waitlist_email",
        },
      }),
    );
    const admission = platformEmailTemplateRenderer.render(
      message({
        subject: "Your Chase Sets beta access is open",
        templateId: "waitlist_nurture_wave_admitted",
        templateData: {
          ...footer,
          preferencesLink: "https://marketplace.chasesets.com/?notifications=settings",
        },
      }),
    );

    expect(welcome.textBody).toContain("Read the founders offer terms:");
    expect(welcome.textBody).toContain("Open your founders circle Discord invite:");
    expect(welcome.textBody).toContain("Your referral link:");
    expect(welcome.textBody).toContain("because you joined the Chase Sets waitlist");
    expect(admission.textBody).toContain("Manage early-access email preferences:");
  });

  it("renders the waitlist confirmation as early access marketing copy", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Welcome to Chase Sets early access",
        templateId: "waitlist_signup_confirmation",
        templateData: {
          headline: "You are on the early access list.",
          intro:
            "Thanks for requesting early access. Chase Sets is building a faster card marketplace for collectors who want sharper pricing, lower seller fees, and cleaner buying and selling workflows.",
          nextStep: "We will send launch updates and beta invites as access opens.",
        },
      }),
    );

    expect(rendered.subject).toBe("Welcome to Chase Sets early access");
    expect(rendered.textBody).toContain("You are on the early access list.");
    expect(rendered.textBody).toContain("lower seller fees");
    expect(rendered.textBody).toContain("launch updates and beta invites");
    expect(rendered.textBody).not.toContain("A Chase Sets account update is available.");
    expect(rendered.textBody).not.toContain("signupId:");
    expect(rendered.htmlBody).toContain("Card marketplace updates");
    expect(rendered.htmlBody).toContain("background:#f4f6f2");
    expect(rendered.htmlBody).toContain("Welcome to Chase Sets early access");
    expect(rendered.htmlBody).toContain("lower seller fees");
  });

  it("keeps the generic fallback for unknown operational templates", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Account update",
        templateId: "unknown_template",
        templateData: { status: "updated" },
      }),
    );

    expect(rendered.textBody).toContain("A Chase Sets account update is available.");
    expect(rendered.textBody).toContain("status: updated");
  });

  it("renders guest checkout claim links as order-save email copy", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Save your Chase Sets order",
        templateId: "auth_guest_checkout_claim_link",
        templateData: {
          claimLink: "https://chasesets.com/checkout/payments/pay_1?claimContinuation=cont_1",
        },
      }),
    );

    expect(rendered.subject).toBe("Save your Chase Sets order");
    expect(rendered.textBody).toContain("save your guest checkout order");
    expect(rendered.textBody).toContain("https://chasesets.com/checkout/payments/pay_1?claimContinuation=cont_1");
    expect(rendered.textBody).not.toContain("A Chase Sets account update is available.");
  });

  it("renders order confirmation copy with the support-safe order reference, never the raw ULID", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Order ORD-E6K7M8N9 confirmed",
        templateId: "order_confirmed",
        templateData: { orderReference: "ORD-E6K7M8N9", orderTotal: "18.50" },
      }),
    );

    expect(rendered.textBody).toContain("Order reference: ORD-E6K7M8N9");
    expect(rendered.textBody).toContain("Order total: 18.50");
    expect(rendered.textBody).not.toContain("ord_01");
    expect(rendered.htmlBody).toContain("Order ORD-E6K7M8N9 confirmed");
  });

  it("cancellation mapper output renders through the real renderer", async () => {
    const unusedPool = {
      query: async () => {
        throw new Error("Renderer proof must capture the outbox boundary before SQL");
      },
      connect: async () => {
        throw new Error("Renderer proof must not open a database connection");
      },
    } satisfies Parameters<typeof notificationsModule.createServices>[0];
    const services = notificationsModule.createServices(unusedPool, {});
    const messages: NotificationMessage[] = [];
    vi.spyOn(services.notificationOutbox, "enqueueNotification").mockImplementation(async (input) => {
      messages.push(input.message);
    });
    const subscriptions = notificationsModule.buildSubscriptions?.(services) ?? [];
    const cancellationHandlers = subscriptions.flatMap((subscription) => {
      const handler = subscription.handlers["ordering.order.cancelled"];
      return handler ? [handler] : [];
    });
    expect(cancellationHandlers).toHaveLength(1);
    const handler = cancellationHandlers[0];
    if (!handler) throw new Error("Expected public Notifications cancellation subscription");
    const copies = [
      ["pending-reservation", "You have not been charged."],
      ["pending-payment", "View your order for any payment or refund details."],
      ["ready-for-fulfillment", "View your order for any payment or refund details."],
      ["synthetic-future-status", "View your order for details about this cancellation."],
    ] as const;
    for (const [statusBeforeCancellation, moneyLine] of copies) {
      for (const orderId of ["ord_01ARZ3NDEKTSV4RRFFQ69G5FAV", 'synthetic_<order>&"']) {
        messages.length = 0;
        const data: OrderingOrderCancelledPayload = {
          orderId,
          cancelledAt: "2026-09-02T00:00:00.000Z",
          reservationRequests: [],
          buyerAccountId: "acc_buyer",
          buyerEmail: " buyer@example.test ",
          reason: "seller-cancelled",
          statusBeforeCancellation,
        };
        await handler({
          id: "evt_synthetic_renderer",
          tenantId: "tnt_synthetic",
          streamId: "synthetic_stream",
          streamVersion: 1,
          globalPosition: parseGlobalPosition("1"),
          trace: { traceId: "synthetic_trace" },
          audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
          timing: {
            occurredAt: parseIsoUtcTimestamp("2026-09-02T00:00:00.000Z"),
            recordedAt: parseIsoUtcTimestamp("2026-09-02T00:00:00.000Z"),
          },
          metadata: {},
          type: "ordering.order.cancelled",
          data,
        });
        expect(messages).toHaveLength(1);
        const mapped = messages[0];
        if (!mapped) throw new Error("Expected cancellation message");
        const channel = mapped.channels.find((candidate) => candidate.channel === "email");
        if (!channel) throw new Error("Expected cancellation email channel");
        const requests: SesSendEmailRequest[] = [];
        const adapter = createSesEmailNotificationAdapter({
          fromEmail: "synthetic-sender@example.test",
          templateRenderer: platformEmailTemplateRenderer,
          sendRequest: async (request) => {
            requests.push(request);
            return { MessageId: "synthetic_message" };
          },
        });
        await adapter.sendNotificationChannel({ deliveryId: "synthetic_delivery", message: mapped, channel });
        expect(requests).toHaveLength(1);
        const request = requests[0]!;
        const reference = orderId.startsWith("ord_01") ? "ORD-Q69G5FAV" : orderId;
        const headline = `Order ${reference} cancelled`;
        const purchaseHref = `/account/purchases/${encodeURIComponent(orderId)}`;
        expect(request.Destination.ToAddresses).toEqual(["buyer@example.test"]);
        expect(request.Content.Simple.Subject.Data).toBe(headline);
        expect(request.Content.Simple.Body.Text.Data).toBe(
          [headline, "", headline, moneyLine, purchaseHref, "", "Chase Sets"].join("\n"),
        );
        const html = request.Content.Simple.Body.Html.Data;
        expect(html).toContain("<!doctype html>");
        expect(html).toContain(moneyLine);
        expect(html).toContain(
          purchaseHref
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll('"', "&quot;"),
        );
        expect(html).not.toContain("<order>");
        for (const output of [html, request.Content.Simple.Body.Text.Data]) {
          expect(output).not.toMatch(
            /A Chase Sets account update is available|headline:|moneyLine:|purchaseHref:|reorder/i,
          );
        }
      }
    }
  });

  it("retired cancellation template has no special renderer", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Synthetic retired template",
        templateId: "order_payment_deadline_cancelled",
        templateData: { orderReference: "ORD-SYNTHETIC", reorderHref: "/synthetic-retired" },
      }),
    );
    expect(rendered.textBody).toBe(
      "Synthetic retired template\n\nA Chase Sets account update is available.\norderReference: ORD-SYNTHETIC\nreorderHref: /synthetic-retired\n\nChase Sets",
    );
    expect(rendered.textBody).not.toContain("Your Chase Sets order was cancelled after the payment deadline passed.");
  });

  it("renders support-case email copy with the display reference", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Support request SUP-E6K7M8N9 opened for order ORD-E6K7M8N9",
        templateId: "support_request_opened",
        templateData: {
          supportReference: "SUP-E6K7M8N9",
          supportRequestId: "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8N9",
          orderId: "ord_01JZ6DKP7S7Z4AZ5N5E6K7M8N9",
          flowType: "product-not-received",
        },
      }),
    );

    expect(rendered.textBody).toContain("Support reference: SUP-E6K7M8N9");
    expect(rendered.textBody).not.toContain("sup_01JZ6DKP7S7Z4AZ5N5E6K7M8N9");
  });

  it("renders payment captured copy with the borrowed order reference", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Payment received for ORD-E6K7M8N9",
        templateId: "payment_captured",
        templateData: { paymentReference: "ORD-E6K7M8N9", amount: "20.00", currencyCode: "USD" },
      }),
    );

    expect(rendered.textBody).toContain("Payment reference: ORD-E6K7M8N9");
    expect(rendered.textBody).toContain("Amount: 20.00 USD");
  });

  it("renders shipment delivered copy with the support-safe order reference, never the raw ULID", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Shipment delivered for order ORD-E6K7M8N9",
        templateId: "shipment_delivered",
        templateData: { orderReference: "ORD-E6K7M8N9", trackingNumber: "940000000000000000" },
      }),
    );

    expect(rendered.textBody).toContain("Order reference: ORD-E6K7M8N9");
    expect(rendered.textBody).toContain("Tracking number: 940000000000000000");
    expect(rendered.textBody).not.toContain("ord_01");
    expect(rendered.htmlBody).toContain("Shipment delivered for order ORD-E6K7M8N9");
  });

  it("renders auth magic links as absolute sign-in URLs", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Your Chase Sets sign-in link",
        templateId: "auth_magic_link",
        templateData: {
          magicLink: "https://marketplace.chasesets.com/sign-in/magic?token=magic_token&returnTo=%2Faccount",
        },
      }),
    );

    expect(rendered.subject).toBe("Your Chase Sets sign-in link");
    expect(rendered.textBody).toContain("Use this secure link to sign in to Chase Sets:");
    expect(rendered.textBody).toContain(
      "https://marketplace.chasesets.com/sign-in/magic?token=magic_token&returnTo=%2Faccount",
    );
    expect(rendered.textBody).not.toContain("A Chase Sets account update is available.");
  });

  it("renders invitation acceptance links with account and role context", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "You're invited to Competitive Cards",
        templateId: "auth_invitation_acceptance_link",
        templateData: {
          invitationLink: "https://marketplace.chasesets.com/invite/ivt_1?token=invite_token",
          accountName: "Competitive Cards",
          roleLabel: "Member",
        },
      }),
    );

    expect(rendered.subject).toBe("You're invited to Competitive Cards");
    expect(rendered.textBody).toContain("Competitive Cards");
    expect(rendered.textBody).toContain("Member");
    expect(rendered.textBody).toContain("https://marketplace.chasesets.com/invite/ivt_1?token=invite_token");
    expect(rendered.textBody).not.toContain("A Chase Sets account update is available.");
  });

  it("says what changed about signing in and what to do if it was somebody else", () => {
    const rendered = platformEmailTemplateRenderer.render(
      message({
        subject: "Your Chase Sets password was changed",
        templateId: "auth_sign_in_method_changed",
        templateData: {
          headline: "Your password was changed on December 29, 2026 at 5:12 AM UTC.",
          securityLink: "https://marketplace.chasesets.com/account/security",
        },
      }),
    );

    expect(rendered.textBody.split("\n")).toEqual([
      "Your Chase Sets password was changed",
      "",
      "Your password was changed on December 29, 2026 at 5:12 AM UTC.",
      "If this was you, you don't need to do anything.",
      "If it wasn't you, someone else may be able to sign in to your account. Set a new password, which signs out every other browser, and remove any passkey you don't recognize:",
      "https://marketplace.chasesets.com/account/security",
      "",
      "If you can't sign in, ask for an email link on the sign-in page. If you need help, contact support@chasesets.com.",
      "",
      "Chase Sets",
    ]);
    expect(rendered.htmlBody).toContain('<a href="https://marketplace.chasesets.com/account/security"');
  });
});

function message(
  overrides: Pick<TransactionalEmailMessage, "subject" | "templateId" | "templateData">,
): TransactionalEmailMessage {
  return {
    messageType: "public-presence.waitlist-signup.recorded",
    criticality: "operational",
    to: [{ email: "collector@example.com" }],
    templateVersion: 1,
    locale: "en",
    idempotencyKey: "public-presence:waitlist-signup-confirmation:wls_collector",
    correlationId: "req_123",
    actor: { userId: null, accountId: null },
    ...overrides,
  };
}
