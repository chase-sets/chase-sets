import {
  UCP_MCP_CART_REVIEW_RESOURCE_URI,
  UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI,
  UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
} from "@chase-sets/platform-runtime/ucp-contracts";

/** The files `main.ts` reads. Without its file a widget is not there. */
export const widgetFiles = {
  [UCP_MCP_PRODUCT_CARDS_RESOURCE_URI]: "product-cards.html",
  [UCP_MCP_CART_REVIEW_RESOURCE_URI]: "cart-review.html",
  [UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI]: "checkout-handoff.html",
};
