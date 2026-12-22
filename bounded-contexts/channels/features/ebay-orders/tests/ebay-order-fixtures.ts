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
    fulfillmentStartInstructions: [
      {
        fulfillmentInstructionsType: "SHIP_TO",
        ebaySupportedFulfillment: false,
        shippingStep: {
          shippingServiceCode: "USPSParcel",
          shipTo: {
            fullName: "Synthetic Buyer",
            email: "x@y.test",
            primaryPhone: { phoneNumber: "555-0100" },
            contactAddress: {
              addressLine1: "1 Test St",
              city: "Austin",
              stateOrProvince: "TX",
              postalCode: "78701",
              countryCode: "US",
            },
          },
        },
      },
    ],
    lineItems: [
      {
        lineItemId: `${orderId}-line`,
        legacyItemId: "123",
        sku: "test",
        quantity: 1,
        lineItemCost: { value: "15.00", currency: "USD" },
        ...line,
      },
    ],
    ...order,
  };
}
