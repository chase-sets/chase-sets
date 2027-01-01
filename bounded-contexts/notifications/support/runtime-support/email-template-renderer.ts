import type { TransactionalEmailMessage, TransactionalEmailTemplateRenderer } from "@chase-sets/outbound-messaging";

export const platformEmailTemplateRenderer: TransactionalEmailTemplateRenderer = {
  render(message) {
    const unsubscribeUrl = isCommercialWaitlistEmail(message) ? commercialFooter(message).unsubscribeLink : undefined;
    const bodyLines = renderPlatformEmailBodyLines(message);
    const textBody = [message.subject, "", ...bodyLines].join("\n");
    const htmlBody = renderBrandedHtmlEmail(message.subject, bodyLines);

    return {
      subject: message.subject,
      htmlBody,
      textBody,
      ...(unsubscribeUrl ? { unsubscribeUrl } : {}),
    };
  },
};

/** News and invitations to the waitlist. `waitlist_signup_confirmation` only confirms a signup. */
function isCommercialWaitlistEmail(message: TransactionalEmailMessage) {
  return message.templateId.startsWith("waitlist_nurture_") || message.templateId === "waitlist_beta_invitation";
}

/** A commercial email without a way to stop it or our postal address is not sent, one queued by an older release too. */
function commercialFooter(message: TransactionalEmailMessage) {
  const unsubscribeLink = String(message.templateData.unsubscribeLink ?? "");
  const postalAddress = String(message.templateData.postalAddress ?? "");
  if (!unsubscribeLink || !postalAddress) {
    throw new Error("A waitlist email needs its unsubscribe link and our postal address.");
  }
  return { unsubscribeLink, postalAddress };
}

function renderBrandedHtmlEmail(subject: string, bodyLines: readonly string[]) {
  const contentHtml = bodyLines
    .filter((line) => line.trim().length > 0 && line.trim() !== "Chase Sets")
    .map((line, index) => {
      const escaped = linkifyEscapedText(escapeHtml(line));
      const weight = index === 0 ? "600" : "400";
      const size = index === 0 ? "18px" : "15px";
      return `<p style="margin:0 0 16px 0;color:#26312b;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:${size};font-weight:${weight};line-height:1.55;">${escaped}</p>`;
    })
    .join("");

  return [
    "<!doctype html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>',
    '<body style="margin:0;padding:0;background:#f4f6f2;color:#141a16;">',
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(subject)}</div>`,
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#f4f6f2;">',
    '<tr><td align="center" style="padding:32px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:640px;">',
    '<tr><td style="padding:0 0 14px 0;">',
    "<div style=\"font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:22px;font-weight:700;letter-spacing:0;color:#101511;\">Chase Sets</div>",
    "<div style=\"margin-top:4px;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:13px;color:#5f6f65;\">Card marketplace updates</div>",
    "</td></tr>",
    '<tr><td style="background:#ffffff;border:1px solid #dde5dc;border-radius:8px;padding:32px;box-shadow:0 1px 2px rgba(20,26,22,0.06);">',
    '<div style="width:48px;height:4px;background:#22c55e;border-radius:999px;margin:0 0 22px 0;"></div>',
    `<h1 style="margin:0 0 20px 0;color:#101511;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:28px;font-weight:700;line-height:1.2;">${escapeHtml(subject)}</h1>`,
    contentHtml,
    "<div style=\"margin-top:24px;padding-top:20px;border-top:1px solid #e7ece6;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#26312b;\">Chase Sets</div>",
    "</td></tr>",
    "<tr><td style=\"padding:18px 2px 0 2px;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#6d7a70;\">You received this email because of activity or consent on Chase Sets.</td></tr>",
    "</table>",
    "</td></tr>",
    "</table>",
    "</body>",
    "</html>",
  ].join("");
}

function renderPlatformEmailBodyLines(message: TransactionalEmailMessage): readonly string[] {
  if (isCommercialWaitlistEmail(message)) {
    return renderWaitlistNurtureBodyLines(message);
  }

  if (message.templateId === "auth_magic_link") {
    return [
      "Use this secure link to sign in to Chase Sets:",
      String(message.templateData.magicLink ?? ""),
      "",
      "This link expires soon. If you did not request this email, you can ignore it.",
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "auth_invitation_acceptance_link") {
    const invitationLink = String(message.templateData.invitationLink ?? "");
    const accountName = String(message.templateData.accountName ?? "a Chase Sets account");
    const roleLabel = String(message.templateData.roleLabel ?? "member");
    return [
      `You've been invited to ${accountName} as ${roleLabel}.`,
      "Accept your invitation:",
      invitationLink,
      "",
      "This secure link expires soon.",
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "auth_guest_checkout_claim_link") {
    return [
      "Use this secure link to save your guest checkout order to your Chase Sets account:",
      String(message.templateData.claimLink ?? ""),
      "",
      "This link expires soon. If you did not request this email, you can ignore it.",
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "auth_sign_in_method_changed") {
    return [
      String(message.templateData.headline ?? ""),
      "If this was you, you don't need to do anything.",
      "If it wasn't you, someone else may be able to sign in to your account. Set a new password, which signs out every other browser, and remove any passkey you don't recognize:",
      String(message.templateData.securityLink ?? ""),
      "",
      "If you can't sign in, ask for an email link on the sign-in page. If you need help, contact support@chasesets.com.",
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "waitlist_signup_confirmation") {
    return [
      String(message.templateData.headline ?? "You are on the Chase Sets early access list."),
      String(
        message.templateData.intro ??
          "Thanks for requesting early access to a faster card marketplace with sharper pricing and cleaner workflows.",
      ),
      String(message.templateData.nextStep ?? "We will send launch updates and beta invites as access opens."),
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "order_confirmed") {
    return [
      "Your Chase Sets order has been confirmed.",
      `Order reference: ${String(message.templateData.orderReference ?? "")}`,
      `Order total: ${String(message.templateData.orderTotal ?? "")}`,
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "order_cancelled") {
    return [
      String(message.templateData.headline ?? ""),
      String(message.templateData.moneyLine ?? ""),
      String(message.templateData.purchaseHref ?? ""),
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "support_request_opened") {
    return [
      "Your Chase Sets support request was opened.",
      `Support reference: ${String(message.templateData.supportReference ?? message.templateData.supportRequestId ?? "")}`,
      `Order: ${String(message.templateData.orderId ?? "")}`,
      `Issue: ${String(message.templateData.flowType ?? "")}`,
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "support_request_resolved") {
    return [
      "Your Chase Sets support request was resolved.",
      `Support reference: ${String(message.templateData.supportReference ?? message.templateData.supportRequestId ?? "")}`,
      `Order: ${String(message.templateData.orderId ?? "")}`,
      `Issue: ${String(message.templateData.flowType ?? "")}`,
      `Resolution: ${String(message.templateData.resolutionType ?? "")}`,
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "payment_captured") {
    return [
      "Your Chase Sets payment was received.",
      `Payment reference: ${String(message.templateData.paymentReference ?? "")}`,
      `Amount: ${String(message.templateData.amount ?? "")} ${String(message.templateData.currencyCode ?? "")}`,
      "",
      "Chase Sets",
    ];
  }

  if (message.templateId === "shipment_delivered") {
    return [
      "Your Chase Sets shipment has been delivered.",
      `Order reference: ${String(message.templateData.orderReference ?? "")}`,
      `Tracking number: ${String(message.templateData.trackingNumber ?? "")}`,
      "",
      "Chase Sets",
    ];
  }

  const dataLines = Object.entries(message.templateData).map(([key, value]) => `${key}: ${String(value ?? "")}`);
  return ["A Chase Sets account update is available.", ...dataLines, "", "Chase Sets"];
}

function renderWaitlistNurtureBodyLines(message: TransactionalEmailMessage): readonly string[] {
  const data = message.templateData;
  const content = [
    String(data.headline ?? "Your Chase Sets early access update is ready."),
    String(data.intro ?? ""),
    String(data.founders ?? ""),
    String(data.checklist ?? ""),
    String(data.missingAsk ?? ""),
  ].filter((line) => line.trim().length > 0);
  const detailsLink = String(data.detailsLink ?? data.welcomeLink ?? "");
  const foundersTermsLink = String(data.foundersTermsLink ?? "");
  const discordInviteLink = String(data.discordInviteLink ?? "");
  const preferencesLink = String(data.preferencesLink ?? "");
  const referralLink = String(data.referralLink ?? "");
  const { unsubscribeLink, postalAddress } = commercialFooter(message);

  return [
    ...content,
    ...(detailsLink ? ["Open the next step:", detailsLink] : []),
    ...(foundersTermsLink ? ["Read the founders offer terms:", foundersTermsLink] : []),
    ...(discordInviteLink ? ["Open your founders circle Discord invite:", discordInviteLink] : []),
    ...(referralLink ? ["Your referral link:", referralLink] : []),
    "",
    ...(preferencesLink
      ? ["Manage early-access email preferences:", preferencesLink]
      : ["You received this early-access email because you joined the Chase Sets waitlist."]),
    "Stop news and invitations from the waitlist:",
    unsubscribeLink,
    postalAddress,
    "",
    "Chase Sets",
  ];
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function linkifyEscapedText(value: string) {
  return value.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" rel="noopener noreferrer">$1</a>');
}
