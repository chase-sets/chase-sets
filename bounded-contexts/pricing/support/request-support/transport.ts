import { attachResponseMetadata, readApiErrorMessage } from "@chase-sets/http/responses";

export class PricingApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(readApiErrorMessage(body, `API error ${status}`));
  }
}

export async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new PricingApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as T;
}

export function pricingWriteHeaders(headers: HeadersInit | undefined, requestKey: string) {
  return { ...Object.fromEntries(new Headers(headers)), "Idempotency-Key": requestKey };
}
