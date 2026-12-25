import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import type { ListResponse } from "@chase-sets/http/responses";
import type { buildOrderingApi } from "../../../api";
import { parseJsonResponse, type OrderingClientTransport } from "../../../support/request-support/client";
import type { OrderCleanupAuthorityReport } from "./cleanup-authority";
import type {
  AcceptedOfferOrder,
  CheckoutFulfillmentPreview,
  CreateCheckoutOrdersRequest,
  CreateCheckoutOrdersResponse,
  ObserveOrderCleanupAuthorityRequest,
  OrderListSummary,
  PreviewCheckoutFulfillmentRequest,
  PurchaseDetail,
  PurchaseListItem,
  SaleDetail,
  SaleListItem,
} from "./contracts";

type OrderingApiApp = ReturnType<typeof buildOrderingApi>;

export function createOrdersClient({ baseUrl, configuredFetch, headers }: OrderingClientTransport) {
  const client = honoClientResource(hc<OrderingApiApp>(baseUrl, { fetch: configuredFetch }));

  return {
    async createCheckoutOrders(body: CreateCheckoutOrdersRequest): Promise<CreateCheckoutOrdersResponse> {
      return parseJsonResponse(
        await client.account.purchases.checkout.$post({
          json: body,
          header: headers,
        }),
      );
    },
    async previewCheckoutFulfillment(body: PreviewCheckoutFulfillmentRequest): Promise<CheckoutFulfillmentPreview> {
      return parseJsonResponse(
        await client.account.purchases.checkout.preview.$post({
          json: body,
          header: headers,
        }),
      );
    },
    async listPurchases(
      query = "",
    ): Promise<ListResponse<PurchaseListItem> & { limit: number; offset: number; summary: OrderListSummary }> {
      return parseJsonResponse(
        await client.account.purchases.$get({
          query: Object.fromEntries(new URLSearchParams(query)),
          header: headers,
        }),
      );
    },
    async listAcceptedOfferOrders(
      offerIds: readonly string[],
    ): Promise<Readonly<{ items: readonly AcceptedOfferOrder[]; count: number }>> {
      return parseJsonResponse(
        await client.account.purchases["accepted-offers"].$get({
          query: { offerIds: offerIds.join(",") },
          header: headers,
        }),
      );
    },
    async getPurchase(purchaseId: string): Promise<PurchaseDetail> {
      return parseJsonResponse(
        await client.account.purchases[":id"].$get({
          param: { id: purchaseId },
          header: headers,
        }),
      );
    },
    /**
     * N8: read-only cleanup-authority observation for one purchase. The route
     * only exists while the host mounts the Inventory cleanup authority.
     */
    async observeCleanupAuthority(
      purchaseId: string,
      body: ObserveOrderCleanupAuthorityRequest,
    ): Promise<OrderCleanupAuthorityReport> {
      return parseJsonResponse(
        await client.account.purchases[":id"]["cleanup-authority"].$post({
          param: { id: purchaseId },
          json: body,
          header: headers,
        }),
      );
    },
    async cancelPurchase(purchaseId: string) {
      return parseJsonResponse(
        await client.account.purchases[":id"].cancel.$post({
          param: { id: purchaseId },
          json: {},
          header: headers,
        }),
      );
    },
    async listSales(
      query = "",
    ): Promise<ListResponse<SaleListItem> & { limit: number; offset: number; summary: OrderListSummary }> {
      return parseJsonResponse(
        await client.account.sales.$get({
          query: Object.fromEntries(new URLSearchParams(query)),
          header: headers,
        }),
      );
    },
    async getSale(saleId: string): Promise<SaleDetail> {
      return parseJsonResponse(
        await client.account.sales[":id"].$get({
          param: { id: saleId },
          header: headers,
        }),
      );
    },
    async cancelSale(saleId: string) {
      return parseJsonResponse(
        await client.account.sales[":id"].cancel.$post({
          param: { id: saleId },
          json: {},
          header: headers,
        }),
      );
    },
  };
}
