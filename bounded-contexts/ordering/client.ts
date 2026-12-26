import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import type { buildOrderingApi } from "./api";
import type {
  CheckoutFulfillmentPreview,
  CreateCheckoutOrdersRequest,
  CreateCheckoutOrdersResponse,
  FindCheckoutOrdersRequest,
  FindCheckoutOrdersResponse,
  PreviewCheckoutFulfillmentRequest,
} from "./features/orders/api/contracts";

type OrderingApiApp = ReturnType<typeof buildOrderingApi>;

/** Ordering's refusal as the caller reads it: the status, and the body with its code. */
class OrderingApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(
      typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "object" &&
        body.error !== null &&
        "message" in body.error
        ? String(body.error.message)
        : `API error ${status}`,
    );
  }
}

export type OrderingApiClientOptions = Readonly<{
  baseUrl: string;
  fetch: typeof globalThis.fetch;
}>;

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new OrderingApiError(response.status, await response.json().catch(() => null));
  }
  return attachResponseMetadata(await response.json(), response) as T;
}

/** What Checkout asks of Ordering: how a cart would be fulfilled, and the orders it becomes. */
export function createOrderingApiClient({ baseUrl, fetch }: OrderingApiClientOptions) {
  const client = honoClientResource(hc<OrderingApiApp>(baseUrl, { fetch }));

  return {
    async createCheckoutOrders(body: CreateCheckoutOrdersRequest): Promise<CreateCheckoutOrdersResponse> {
      return parseJsonResponse(await client.account.purchases.checkout.$post({ json: body }));
    },
    async previewCheckoutFulfillment(body: PreviewCheckoutFulfillmentRequest): Promise<CheckoutFulfillmentPreview> {
      return parseJsonResponse(await client.account.purchases.checkout.preview.$post({ json: body }));
    },
    async findCheckoutOrders(query: FindCheckoutOrdersRequest): Promise<FindCheckoutOrdersResponse> {
      return parseJsonResponse(await client.account.purchases.checkout.orders.$get({ query }));
    },
  };
}
