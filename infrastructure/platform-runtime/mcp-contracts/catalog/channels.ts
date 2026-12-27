import { agentOAuthScopesForPermissions } from "@chase-sets/auth-context";
import {
  type McpServiceDescriptor,
  arrayProperty,
  booleanProperty,
  integerProperty,
  nullableProperty,
  objectSchema,
  readBoundary,
  readTool,
  service,
  stringProperty,
} from "@chase-sets/platform-runtime/mcp-contracts/builders";

/** What a sale earned shows the seller's costs and margins, so it needs every permission those come from. */
const saleEarningsPermissions = ["orders.view", "inventory.view", "payouts.view"] as const;

const saleChannels = ["tcgplayer", "ebay", "chase-sets"] as const;
const earningsParts = ["total", "refund", "fees", "postage", "cost"] as const;

const saleEarningsOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    days: integerProperty("Length of the period in days."),
    limited: booleanProperty("True when the period has more sales than are added up; the newest are used."),
    orderCount: integerProperty("Sales in the period."),
    completeCount: integerProperty("Sales whose every part is known. Only these are in the totals."),
    missing: {
      type: "object",
      description: "How many of the sales left out of the totals lack each part. One sale can lack several.",
      additionalProperties: false,
      required: earningsParts,
      properties: {
        total: integerProperty("Sales whose order total is not known."),
        refund: integerProperty("Sales whose refunds are not known."),
        fees: integerProperty("Sales whose fees are not known."),
        postage: integerProperty("Sales with no recorded postage."),
        cost: integerProperty("Sales with a card whose cost is not known."),
      },
    },
    gross: stringProperty(
      "Order totals of the complete sales before refunds, in US dollars. eBay's and Chase Sets' leave out sales tax.",
    ),
    refund: stringProperty("Refunds on the complete sales, in US dollars."),
    fees: stringProperty(
      "Fees on the complete sales, in US dollars: what TCGplayer and eBay reported, and the Chase Sets sales fee with the seller's part of Order Protection.",
    ),
    postage: stringProperty(
      "Postage for the complete sales, in US dollars: labels bought in Chase Sets, and stamped letters at stampCost.",
    ),
    cost: stringProperty("What the cards of the complete sales cost, in US dollars."),
    earned: stringProperty("What the complete sales earned after all of these, in US dollars. It can be negative."),
    estimated: booleanProperty(
      "True when a total includes an estimated cost, a stamped letter at stampCost, or a refund, after which fees or cards may have come back.",
    ),
    stampCost: nullableProperty({
      type: "string",
      description: "What the seller says one stamped letter costs, in US dollars, or null when they have not said.",
    }),
    stampCount: integerProperty(
      "Shipped sales in the period with no label bought in Chase Sets that fit in one letter. They count at stampCost, and lack postage while it is null.",
    ),
    items: arrayProperty("One page of the period's sales, newest first.", {
      type: "object",
      description: "What one sale earned. An amount is null when it is not known, never zero.",
      additionalProperties: false,
      required: [
        "channel",
        "orderNumber",
        "soldAt",
        "quantity",
        "gross",
        "refund",
        "fees",
        "postage",
        "stamped",
        "cost",
        "earned",
        "missing",
        "estimated",
        "uncostedItemId",
      ],
      properties: {
        channel: stringProperty("Where the order was sold.", saleChannels),
        orderNumber: stringProperty("The channel's order number."),
        soldAt: stringProperty("When the order was placed, or paid for on Chase Sets."),
        quantity: integerProperty("Units sold."),
        gross: nullableProperty({
          type: "string",
          description:
            "The order total before refunds, in US dollars. For eBay, items and delivery after discounts, without the sales tax eBay collects. For Chase Sets, items and the shipping paid to the seller.",
        }),
        refund: nullableProperty({ type: "string", description: "What was refunded, in US dollars." }),
        fees: nullableProperty({
          type: "string",
          description:
            "The fees TCGplayer or eBay reported on the order, or the Chase Sets sales fee and the seller's part of Order Protection, in US dollars.",
        }),
        postage: nullableProperty({ type: "string", description: "What postage cost, in US dollars." }),
        stamped: booleanProperty("True when the postage is stampCost, the seller's own figure, not a label's price."),
        cost: nullableProperty({ type: "string", description: "What the cards cost, in US dollars." }),
        earned: nullableProperty({
          type: "string",
          description: "What is left after every part that is known, in US dollars. Not final while a part is missing.",
        }),
        missing: arrayProperty("The parts that are not known.", stringProperty("Part.", earningsParts)),
        estimated: booleanProperty("True when the cost or postage is an estimate or the sale has a refund."),
        uncostedItemId: nullableProperty({
          type: "string",
          description: "An inventory item whose cost the seller can still record.",
        }),
      },
    }),
    next: nullableProperty({ type: "integer", description: "Offset of the next page, or null on the last." }),
    previous: nullableProperty({ type: "integer", description: "Offset of the previous page, or null on the first." }),
  },
  [
    "accountId",
    "days",
    "limited",
    "orderCount",
    "completeCount",
    "missing",
    "gross",
    "refund",
    "fees",
    "postage",
    "cost",
    "earned",
    "estimated",
    "stampCost",
    "stampCount",
    "items",
    "next",
    "previous",
  ],
);

export const channelsService = {
  ...service(
    "channels",
    "Channels",
    "bounded-contexts/channels",
    "Connected sales channels, and what sales on them and on Chase Sets earned.",
    "orders.view",
    ["sale"],
  ),
  resources: [],
  tools: [
    {
      ...readTool(
        "channels",
        "get-sale-earnings",
        "Get Sale Earnings",
        "Read what TCGplayer, eBay and Chase Sets sales earned after refunds, fees, postage and the cards' cost, and which parts are still unknown.",
        "orders.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            days: integerProperty("Length of the period: 7, 30 or 90 days. 30 when left out."),
            offset: integerProperty("Number of sales to skip."),
          },
          ["accountId"],
        ),
        "sale-earnings",
        ["Use to report what sales earned. Say how many sales are left out because a part is not known."],
      ),
      availability: "available",
      permissionBoundary: {
        ...readBoundary("orders.view"),
        requiredPermissions: saleEarningsPermissions,
        requiredScopes: agentOAuthScopesForPermissions(saleEarningsPermissions),
      },
      outputSchema: saleEarningsOutputSchema,
    },
  ],
} as const satisfies McpServiceDescriptor;
