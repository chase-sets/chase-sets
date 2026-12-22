type Json = Record<string, unknown>;

/** One order as eBay's Fulfillment API answers it, buyer details included. */
export function ebayOrder(orderId: string, changes: Json & { line?: Json } = {}): Json {
  const { line, ...order } = changes;
  return {
    orderId,
    creationDate: "2026-12-20T10:00:00.000Z",
    orderFulfillmentStatus: "NOT_STARTED",
    orderPaymentStatus: "PAID",
    cancelStatus: { cancelState: "NONE_REQUESTED", cancelRequests: [] },
    buyer: {
      username: "synthetic-buyer",
      buyerRegistrationAddress: { fullName: "Synthetic Buyer", email: "x@y.test" },
    },
    fulfillmentStartInstructions: [{ shippingStep: { shipTo: { contactAddress: { city: "Austin" } } } }],
    lineItems: [
      {
        lineItemId: `${orderId}-line`,
        legacyItemId: "123",
        sku: "test",
        title: "Dragonite",
        quantity: 1,
        lineItemCost: { value: "15.00", currency: "USD" },
        ...line,
      },
    ],
    ...order,
  };
}
