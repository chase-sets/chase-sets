import {
  defaultShippedMessageTemplate,
  shippedMessageMaxLength,
  validateShippedMessageTemplate,
} from "../../listing-composition/domain/shipped-message";
export { defaultShippedMessageTemplate, shippedMessageMaxLength, validateShippedMessageTemplate };
export const renderedShippedMessageMaxLength = 512;

export type ShippedMessageSetting = Readonly<{ enabled: boolean; template: string }>;

export function renderShippedMessage(
  setting: ShippedMessageSetting,
  publicUrl: string | null,
): Readonly<{ message: string | null; reason: "sent" | "disabled" | "tracking-url-unavailable" }> {
  validateShippedMessageTemplate(setting.template);
  if (!setting.enabled) return { message: null, reason: "disabled" };
  if (!publicUrl) return { message: null, reason: "tracking-url-unavailable" };
  const message = setting.template.replace("{trackingLink}", publicUrl);
  if (!message.includes(publicUrl) || message.length > renderedShippedMessageMaxLength)
    throw new Error("Invalid shipped-message template.");
  return { message, reason: "sent" };
}
