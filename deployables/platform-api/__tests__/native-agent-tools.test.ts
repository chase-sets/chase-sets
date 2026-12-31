import { format } from "prettier";
import { expect, it } from "vitest";
import { mcpServiceCatalog } from "@chase-sets/platform-runtime/mcp-contracts";
import {
  UCP_MCP_CART_REVIEW_RESOURCE_URI,
  UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI,
  UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
} from "@chase-sets/platform-runtime/ucp-contracts";

const file = "../native/src/agent_tools/services.json";
/** The files `main.ts` reads. Without its file a widget is not there. */
const widgets = {
  [UCP_MCP_PRODUCT_CARDS_RESOURCE_URI]: "product-cards.html",
  [UCP_MCP_CART_REVIEW_RESOURCE_URI]: "cart-review.html",
  [UCP_MCP_CHECKOUT_HANDOFF_RESOURCE_URI]: "checkout-handoff.html",
};

// The native API host lists tools and resources from this file. To renew it, run this file with `-u`.
// In CI a difference only fails.
it("gives the native API host the tools and resources of the TypeScript API", async () => {
  const written = JSON.stringify({ widgets, services: mcpServiceCatalog });
  await expect(await format(written, { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
});
