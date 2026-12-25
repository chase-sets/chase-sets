const supportReason = /^Support ([A-Za-z0-9_-]{1,80}): ([\s\S]*)$/;
const supportReasonsWithFixedWording: ReadonlySet<string> = new Set([
  "platform-coverage remedy refund released.",
  "return refund released after inspection window.",
]);
const orderCancellationReason = /^Self-service purchase cancellation for order [A-Za-z0-9_-]{1,80}\.$/;

/**
 * The reason a refund carries to the payment processor. A reason made only of fixed wording and an
 * id goes as it is. A support reason that carries written text goes as its support request id
 * alone, and any other reason as one fixed word, so nothing a person wrote leaves with the refund
 * and the reason always fits the processor's limit.
 *
 * It depends on the recorded reason only, so every submission of one refund sends the same reason.
 */
export function processorRefundReason(reason: string): string {
  const support = supportReason.exec(reason);
  if (support) return supportReasonsWithFixedWording.has(support[2]!) ? reason : `Support ${support[1]}`;
  return orderCancellationReason.test(reason) ? reason : "Refund";
}
