import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata, readApiErrorMessage } from "@chase-sets/http/responses";
import type { buildInventoryApi } from "./api";
import type { InventoryMutationReceipt } from "./support/runtime-support/mutation-attempt";

type InventoryApiApp = ReturnType<typeof buildInventoryApi>;

/** Inventory's refusal as the caller reads it: the status, and the body with its code. */
class InventoryApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(readApiErrorMessage(body, `API error ${status}`));
  }
}

export type InventoryApiClientOptions = Readonly<{
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  /** The caller's own id for its one write, which a repeat sends again so that Inventory applies it once. */
  mutationAttemptId: string;
}>;

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new InventoryApiError(response.status, await response.json().catch(() => null));
  }
  return attachResponseMetadata(await response.json(), response) as T;
}

/** The stock Checkout reserves and releases, and the result of a write whose answer was lost. */
export function createInventoryApiClient({ baseUrl, fetch, mutationAttemptId }: InventoryApiClientOptions) {
  const client = honoClientResource(hc<InventoryApiApp>(baseUrl, { fetch }));
  const header = { "Inventory-Mutation-Attempt": mutationAttemptId };

  return {
    async getMutationAttempt(id: string): Promise<InventoryMutationReceipt | null> {
      const response = await client["mutation-attempts"][":id"].$get({ param: { id } });
      if (response.status === 404) return null;
      return parseJsonResponse<InventoryMutationReceipt>(response);
    },
    async createCheckoutReservation(body: Record<string, unknown>) {
      return parseJsonResponse(await client["checkout-reservations"].$post({ json: body, header }));
    },
    async releaseCheckoutReservation(id: string, body: Readonly<{ checkoutSessionId: string; lineKey?: string }>) {
      return parseJsonResponse(
        await client["checkout-reservations"][":id"].release.$post({ param: { id }, json: body, header }),
      );
    },
  };
}
