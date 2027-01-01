import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata, readApiErrorMessage } from "@chase-sets/http/responses";
import type { buildInventoryApi } from "./api";
import type { CheckoutReservationBatchResult } from "./features/holds/api/checkout-reservation-batch";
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
  /**
   * The caller's own id for its one write, which a repeat sends again so that Inventory applies it once.
   * The lines of a batch each name their own instead.
   */
  mutationAttemptId?: string;
}>;

/** What became of one line of a batch: its hold, Inventory's refusal as an error, not known, or nothing yet. */
export type CheckoutReservationAnswer = Readonly<
  | { outcome: "held"; reservation: unknown }
  | { outcome: "refused"; error: Error }
  | { outcome: "unconfirmed" }
  | { outcome: "not-tried" }
>;

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new InventoryApiError(response.status, await response.json().catch(() => null));
  }
  return attachResponseMetadata(await response.json(), response) as T;
}

/** The stock Checkout reserves and releases, and the result of a write whose answer was lost. */
export function createInventoryApiClient({ baseUrl, fetch, mutationAttemptId }: InventoryApiClientOptions) {
  const client = honoClientResource(hc<InventoryApiApp>(baseUrl, { fetch }));
  const header: Record<string, string> = mutationAttemptId ? { "Inventory-Mutation-Attempt": mutationAttemptId } : {};

  return {
    async getMutationAttempt(id: string): Promise<InventoryMutationReceipt | null> {
      const response = await client["mutation-attempts"][":id"].$get({ param: { id } });
      if (response.status === 404) return null;
      return parseJsonResponse<InventoryMutationReceipt>(response);
    },
    async createCheckoutReservation(body: Record<string, unknown>) {
      return parseJsonResponse(await client["checkout-reservations"].$post({ json: body, header }));
    },
    /** Answers for each line, in order. */
    async createCheckoutReservations(
      body: Readonly<{ checkoutSessionId: string; lines: readonly Readonly<Record<string, unknown>>[] }>,
    ): Promise<readonly CheckoutReservationAnswer[]> {
      const { results } = await parseJsonResponse<{ results: readonly CheckoutReservationBatchResult[] }>(
        await client["checkout-reservations"].batch.$post({ json: body }),
      );
      return results.map((result) =>
        result.outcome === "refused"
          ? { outcome: "refused", error: new InventoryApiError(result.status, result.body) }
          : result,
      );
    },
    async releaseCheckoutReservation(id: string, body: Readonly<{ checkoutSessionId: string; lineKey?: string }>) {
      return parseJsonResponse(
        await client["checkout-reservations"][":id"].release.$post({ param: { id }, json: body, header }),
      );
    },
  };
}
