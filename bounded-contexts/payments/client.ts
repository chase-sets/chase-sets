import { hc } from "hono/client";
import type { ZodType } from "zod";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import type { buildPaymentsApi } from "./api";
import type { CreateAccountPaymentRequest } from "./features/payments/api/route";
import {
  paymentsCheckoutStatusSchema,
  paymentsPaymentDetailSchema,
  type PaymentsCheckoutStatus,
  type PaymentsPaymentDetail,
} from "./features/payments/api/contracts";

type PaymentsApiApp = ReturnType<typeof buildPaymentsApi>;

function paymentsApiErrorMessage(status: number, body: unknown) {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as Record<string, unknown>).error;
    if (typeof error === "string") {
      return error;
    }
    if (error && typeof error === "object" && "message" in error) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string" && message.trim()) {
        return message;
      }
    }
  }

  return `API error ${status}`;
}

export class PaymentsApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(paymentsApiErrorMessage(status, body));
  }
}

export type PaymentsApiResponseIssue = Readonly<{ path: readonly PropertyKey[]; code: string }>;

/**
 * A 2xx Payments API body that did not decode. It records where and how decoding failed, never a received
 * value, because these bodies carry `processor_client_secret`.
 */
export class PaymentsApiResponseError extends PaymentsApiError {
  public constructor(public readonly issues: readonly PaymentsApiResponseIssue[]) {
    super(502, { error: { code: "internal_error", message: "Payments API returned an unexpected response." } });
  }
}

export type PaymentsApiClientOptions = Readonly<{
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
}>;

/**
 * Hono's client spreads a header object into each request, which reads only own enumerable keys (a `Headers`
 * instance contributes none). Handing it that same view keeps every payments request's headers unchanged.
 */
function honoHeaderValues(headers: HeadersInit | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(headers ?? {}));
}

type PaymentsApiResponse = Pick<Response, "ok" | "status" | "headers" | "json">;

async function parseJsonResponse<T>(response: PaymentsApiResponse): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new PaymentsApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as T;
}

async function decodeJsonResponse<T extends object>(response: PaymentsApiResponse, schema: ZodType<T>): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new PaymentsApiError(response.status, errorBody);
  }

  const body: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  const decoded = schema.safeParse(body);
  if (!decoded.success) {
    throw new PaymentsApiResponseError(decoded.error.issues.map(({ path, code }) => ({ path, code })));
  }

  return attachResponseMetadata(decoded.data, response);
}

/** What Checkout asks of Payments: the total to pay, the payment it starts, and the payment it already started. */
export function createPaymentsApiClient({ baseUrl, fetch, headers }: PaymentsApiClientOptions) {
  const client = hc<PaymentsApiApp>(baseUrl, { fetch, headers: honoHeaderValues(headers) });

  return {
    async createAccountPayment(body: CreateAccountPaymentRequest): Promise<PaymentsPaymentDetail> {
      return decodeJsonResponse(
        await client.account.payments.$post({
          json: body,
        }),
        paymentsPaymentDetailSchema,
      );
    },
    async getCheckoutPaymentStart(
      sessionId: string,
    ): Promise<{ state: "not-started" | "ambiguous" } | { state: "recorded"; paymentId: string }> {
      return parseJsonResponse(
        await client.account.checkout["payment-start"][":sessionId"].$get({
          param: { sessionId },
        }),
      );
    },
    async getCheckoutStatus(
      params: Readonly<{
        orderIds: readonly string[];
        currencyCode?: string;
        requestedBalanceCreditAmount?: string | null;
        paymentMethodCategory?: string | null;
      }>,
    ): Promise<PaymentsCheckoutStatus> {
      const query = {
        orderIds: params.orderIds.join(","),
        currencyCode: params.currencyCode ?? "usd",
        requestedBalanceCreditAmount: params.requestedBalanceCreditAmount ?? undefined,
        paymentMethodCategory: params.paymentMethodCategory ?? undefined,
      };
      return decodeJsonResponse(
        await client.account.checkout.status.$get({
          query,
        }),
        paymentsCheckoutStatusSchema,
      );
    },
    async previewCheckoutStatus(
      params: Readonly<{
        amount: string;
        currencyCode?: string;
        requestedBalanceCreditAmount?: string | null;
        paymentMethodCategory?: string | null;
      }>,
    ): Promise<PaymentsCheckoutStatus> {
      return decodeJsonResponse(
        await client.account.checkout["preview-status"].$get({
          query: {
            amount: params.amount,
            currencyCode: params.currencyCode ?? "usd",
            requestedBalanceCreditAmount: params.requestedBalanceCreditAmount ?? undefined,
            paymentMethodCategory: params.paymentMethodCategory ?? undefined,
          },
        }),
        paymentsCheckoutStatusSchema,
      );
    },
  };
}
