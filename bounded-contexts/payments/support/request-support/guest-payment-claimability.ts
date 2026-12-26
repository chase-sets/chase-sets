import { createPaymentsRequestApiClient } from "../../features/payments/api/request-client";

export async function readGuestPaymentClaimability(
  request: Request,
  paymentId: string,
): Promise<Readonly<{ claimable: boolean }>> {
  const payment = await createPaymentsRequestApiClient(request).getAccountPayment(paymentId);
  const result = { claimable: payment.status === "captured" };
  for (const key of [...Object.getOwnPropertySymbols(payment), "commandReceipt"]) {
    const descriptor = Object.getOwnPropertyDescriptor(payment, key);
    if (descriptor) Object.defineProperty(result, key, descriptor);
  }
  return result;
}
