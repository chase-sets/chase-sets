export { createOrderingApiClient, orderingApi, OrderingApiError } from "../../client";
export type {
  CheckoutFulfillmentPreview,
  OrderingApiClientOptions,
  OrderListSummary,
  PurchaseDetail,
  PurchaseListItem,
  SaleDetail,
  SaleListItem,
} from "../../client";
import { createOrderingApiClient, type OrderingApiClientOptions } from "../../client";
import { orderingRequestOptions } from "./request-options";

export function createOrderingRequestApiClient(
  request: Request,
  options: Pick<OrderingApiClientOptions, "fetch"> = {},
) {
  return createOrderingApiClient(orderingRequestOptions(request, options.fetch));
}
