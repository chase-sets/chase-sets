import type { ListResponse } from "@chase-sets/http/responses";
import { parseJsonResponse, type InventoryClientTransport } from "../../../support/request-support/transport";
import type { InventoryRecoveredItemRow } from "../read-model/queries";

export function createRecoveredItemsClient({ client, headers }: InventoryClientTransport) {
  return {
    async listRecoveredItems(query = ""): Promise<ListResponse<InventoryRecoveredItemRow>> {
      return parseJsonResponse(
        await client["recovered-items"].$get({
          query: Object.fromEntries(new URLSearchParams(query)),
          header: headers,
        }),
      );
    },
    async getRecoveredItem(
      id: string,
    ): Promise<InventoryRecoveredItemRow & { audit: readonly unknown[]; values: readonly unknown[] }> {
      return parseJsonResponse(await client["recovered-items"][":id"].$get({ param: { id }, header: headers }));
    },
    async getRecoveredItemMetrics(): Promise<Record<string, string | number>> {
      return parseJsonResponse(await client["recovered-items"].metrics.$get({ header: headers }));
    },
    async executeRecoveredItemAction(id: string, body: Record<string, unknown>) {
      return parseJsonResponse(
        await client["recovered-items"][":id"].actions.$post({ param: { id }, json: body, header: headers }),
      );
    },
  };
}
