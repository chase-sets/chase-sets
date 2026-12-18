import { OutboundSyncError } from "./contracts";

export const defaultShippedMessageTemplate = "Your order has shipped. Track it here: {trackingLink}";
export const shippedMessageMaxLength = 512;

export type ShippedMessageSetting = Readonly<{ enabled: boolean; template: string }>;

export function validateShippedMessageTemplate(template: string): void {
  if (template.length > shippedMessageMaxLength || template.includes("<") || template.includes(">")) invalid();
  const placeholders = template.match(/\{[^}]+\}/g) ?? [];
  if (
    placeholders.some((placeholder) => placeholder !== "{trackingLink}") ||
    placeholders.filter((p) => p === "{trackingLink}").length > 1
  )
    invalid();
  if (template.length > 0 && !template.includes("{trackingLink}")) invalid();
}

export function renderShippedMessage(
  setting: ShippedMessageSetting,
  publicUrl: string | null,
): Readonly<{ message: string | null; reason: "sent" | "disabled" | "tracking-url-unavailable" }> {
  validateShippedMessageTemplate(setting.template);
  if (!setting.enabled || setting.template.length === 0) return { message: null, reason: "disabled" };
  if (!publicUrl) return { message: null, reason: "tracking-url-unavailable" };
  const message = setting.template.replace("{trackingLink}", publicUrl);
  if (!message.includes(publicUrl) || message.length > shippedMessageMaxLength) invalid();
  return { message, reason: "sent" };
}

function invalid(): never {
  throw new OutboundSyncError("invalid-input", "Invalid shipped-message template.");
}
