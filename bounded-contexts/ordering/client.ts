import { createOrdersClient } from "./features/orders/api/client";
import { createPostagePolicyClient } from "./features/postage-policies/api/client";
import { createOrderingClientTransport, type OrderingApiClientOptions } from "./support/request-support/client";

export type {
  CheckoutFulfillmentPreview,
  CreateCheckoutOrdersRequest,
  CreateCheckoutOrdersResponse,
  ObserveOrderCleanupAuthorityRequest,
  OrderingCheckoutLineSnapshot,
  OrderingCheckoutReservationInput,
  OrderingOrderProjection,
  OrderingOrderProjectionDetail,
  OrderingOrderProjectionHold,
  OrderingOrderProjectionLine,
  OrderListSummary,
  PreviewCheckoutFulfillmentRequest,
  PurchaseDetail,
  PurchaseListItem,
  SaleDetail,
  SaleListItem,
} from "./features/orders/api/contracts";
export type { OrderCleanupAuthorityReport, OrderCleanupAuthorityState } from "./features/orders/api/cleanup-authority";
export type {
  PostagePolicyAdminRecord,
  PostagePolicyCommandRequest,
  PostagePolicyPreviewRequest,
} from "./features/postage-policies/api/contracts";
export { OrderingApiError, type OrderingApiClientOptions } from "./support/request-support/client";

export function createOrderingApiClient(options?: OrderingApiClientOptions) {
  const transport = createOrderingClientTransport(options);

  return {
    ...createOrdersClient(transport),
    ...createPostagePolicyClient(transport),
  };
}

export const orderingApi = createOrderingApiClient();
