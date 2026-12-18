export const defaultShippedMessageTemplate = "Your order has shipped. Track it here: {trackingLink}";
export const shippedMessageMaxLength = 400;

export function validateShippedMessageTemplate(template: string): void {
  const normalized = template.trim();
  if (normalized.length < 1 || normalized.length > shippedMessageMaxLength) invalid();
  if (normalized.includes("<") || normalized.includes(">")) invalid();
  // Exactly one {trackingLink} and no other braces, checked by counting so no input can make it slow.
  const rest = normalized.replace("{trackingLink}", "");
  if (rest === normalized || rest.includes("{") || rest.includes("}")) invalid();
}

function invalid(): never {
  throw new Error("Invalid shipped-message template.");
}
