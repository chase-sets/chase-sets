export const defaultShippedMessageTemplate = "Your order has shipped. Track it here: {trackingLink}";
export const shippedMessageMaxLength = 400;

export function validateShippedMessageTemplate(template: string): void {
  const normalized = template.trim();
  if (normalized.length < 1 || normalized.length > shippedMessageMaxLength) invalid();
  if (normalized.includes("<") || normalized.includes(">")) invalid();
  const placeholders = normalized.match(/\{[^}]+\}/g) ?? [];
  if (placeholders.length !== 1 || placeholders[0] !== "{trackingLink}") invalid();
  if (normalized.replace("{trackingLink}", "").includes("{") || normalized.replace("{trackingLink}", "").includes("}"))
    invalid();
}

function invalid(): never {
  throw new Error("Invalid shipped-message template.");
}
