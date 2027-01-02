import { describe, expect, it } from "vitest";

import {
  flattenMcpTools,
  validateMcpServiceCatalog,
  type McpJsonSchema,
  type McpJsonSchemaProperty,
  type McpServiceDescriptor,
  type McpToolDescriptor,
} from "@chase-sets/platform-runtime/mcp-contracts";
import {
  guardrails,
  idempotencyKeyProperty,
  nullableProperty,
  objectSchema,
  stringProperty,
  writeTool,
} from "@chase-sets/platform-runtime/mcp-contracts/builders";

describe("nullable MCP input schema vocabulary", () => {
  it("publishes standard JSON Schema [<T>, null] for every primitive", () => {
    const nested = {
      kind: stringProperty("Reference kind.", ["support-request"]),
      supportRequestId: stringProperty("Support request identifier."),
    };

    expect(
      [
        nullableProperty({ type: "string", description: "Optional note." }),
        nullableProperty({ type: "number", description: "Declared-value threshold." }),
        nullableProperty({ type: "integer", description: "Optional count." }),
        nullableProperty({ type: "boolean", description: "Optional flag." }),
        nullableProperty({
          type: "object",
          description: "Optional reference.",
          additionalProperties: false,
          required: ["kind", "supportRequestId"],
          properties: nested,
        }),
        nullableProperty({ type: "array", description: "Optional tags.", items: stringProperty("Tag.") }),
      ].map((property) => JSON.stringify(property)),
    ).toEqual([
      '{"type":["string","null"],"description":"Optional note."}',
      '{"type":["number","null"],"description":"Declared-value threshold."}',
      '{"type":["integer","null"],"description":"Optional count."}',
      '{"type":["boolean","null"],"description":"Optional flag."}',
      `{"type":["object","null"],"description":"Optional reference.","additionalProperties":false,"required":["kind","supportRequestId"],"properties":${JSON.stringify(nested)}}`,
      '{"type":["array","null"],"description":"Optional tags.","items":{"type":"string","description":"Tag."}}',
    ]);
  });

  it("authors the tuple only through nullableProperty", () => {
    // @ts-expect-error A hand-written tuple lacks the builder brand.
    const handWritten: McpJsonSchemaProperty = { type: ["string", "null"], description: "Note." };
    // @ts-expect-error enum is excluded: a JSON Schema client would refuse the null the server accepts.
    nullableProperty({ type: "string", description: "Mode.", enum: ["a"] });
    // @ts-expect-error An already nullable property cannot be wrapped again.
    nullableProperty(nullableProperty({ type: "string", description: "Note." }));

    expect(handWritten.type).toEqual(["string", "null"]);
  });

  it("is adopted only by the exact nullable inputs", () => {
    const nullablePaths = flattenMcpTools().flatMap((tool) => [
      ...nullableSchemaPaths(tool.inputSchema, `${tool.name}.input`),
      ...(tool.outputSchema ? nullableSchemaPaths(tool.outputSchema, `${tool.name}.output`) : []),
    ]);

    expect(nullablePaths.sort()).toEqual([
      "catalog.create-category.input.parentCategoryId",
      "catalog.create-item.input.subtitle",
      "catalog.create-product-measure-profile.input.matchBlueprintId",
      "catalog.preview-product-measure-profile.input.matchBlueprintId",
      "catalog.replace-product-contents.input.lines[].containedCatalogItemId",
      "catalog.replace-product-contents.input.lines[].inclusionPolicyId",
      "catalog.replace-product-contents.input.lines[].quantity",
      "catalog.revise-category.input.parentCategoryId",
      "catalog.revise-item-metadata.input.subtitle",
      "catalog.revise-product-measure-profile.input.matchBlueprintId",
      "catalog.set-reference-artwork.input.logo",
      "catalog.set-reference-artwork.input.symbol",
      "channels.get-sale-earnings.output.items[].cost",
      "channels.get-sale-earnings.output.items[].earned",
      "channels.get-sale-earnings.output.items[].fees",
      "channels.get-sale-earnings.output.items[].gross",
      "channels.get-sale-earnings.output.items[].postage",
      "channels.get-sale-earnings.output.items[].refund",
      "channels.get-sale-earnings.output.items[].uncostedItemId",
      "channels.get-sale-earnings.output.next",
      "channels.get-sale-earnings.output.previous",
      "channels.get-sale-earnings.output.stampCost",
      "fulfillment.get-channel-shipping-preferences.output.limits.insuranceFromAmount",
      "fulfillment.get-channel-shipping-preferences.output.limits.signatureFromAmount",
      "fulfillment.update-channel-shipping-preferences.output.limits.insuranceFromAmount",
      "fulfillment.update-channel-shipping-preferences.output.limits.signatureFromAmount",
      "identity.close-account.input.reference",
      "identity.reactivate-account.input.reference",
      "identity.suspend-account.input.reference",
      "inventory.add-stock.input.lines[].marketUnitAmount",
      "inventory.get-import-batch.output.rows[].card_variant",
      "inventory.get-import-batch.output.rows[].item_language_code",
      "inventory.get-import-batch.output.rows[].item_subtitle",
      "inventory.get-import-batch.output.rows[].item_title",
      "inventory.get-import-batch.output.rows[].product_summary",
      "inventory.list-intake-cards.output.items[].choices[].code",
      "inventory.list-intake-cards.output.items[].choices[].label",
      "inventory.preview-stock-cost.output.lines[].marketUnitAmount",
      "inventory.preview-stock-cost.output.lines[].totalAmount",
      "inventory.preview-stock-cost.output.splitBy",
      "marketplace.confirm-unlisted-stock-listings.output.review",
      "marketplace.confirm-unlisted-stock-listings.output.review.pricedAt",
      "marketplace.get-unlisted-stock-review.output.items[].listingId",
      "marketplace.get-unlisted-stock-review.output.items[].priceAmount",
      "marketplace.get-unlisted-stock-review.output.items[].priceBasis",
      "marketplace.get-unlisted-stock-review.output.items[].priceCurrencyCode",
      "marketplace.get-unlisted-stock-review.output.items[].productSummary",
      "marketplace.get-unlisted-stock-review.output.items[].reason",
      "marketplace.get-unlisted-stock-review.output.items[].subtitle",
      "marketplace.get-unlisted-stock-review.output.items[].title",
      "marketplace.get-unlisted-stock-review.output.review",
      "marketplace.get-unlisted-stock-review.output.review.pricedAt",
      "marketplace.set-unlisted-stock-prices.input.prices[].priceAmount",
      "marketplace.set-unlisted-stock-prices.output.review",
      "marketplace.set-unlisted-stock-prices.output.review.pricedAt",
      "marketplace.start-unlisted-stock-review.output.review",
      "marketplace.start-unlisted-stock-review.output.review.pricedAt",
      "ordering.clone-postage-policy.input.effectiveUntil",
      "ordering.create-postage-policy.input.effectiveUntil",
      "ordering.create-postage-policy.input.insuranceRequiredDeclaredValueAmount",
      "ordering.create-postage-policy.input.signatureRequiredDeclaredValueAmount",
      "ordering.preview-postage-policy.input.policy.insuranceRequiredDeclaredValueAmount",
      "ordering.preview-postage-policy.input.policy.signatureRequiredDeclaredValueAmount",
      "ordering.revise-postage-policy.input.effectiveUntil",
      "ordering.revise-postage-policy.input.insuranceRequiredDeclaredValueAmount",
      "ordering.revise-postage-policy.input.signatureRequiredDeclaredValueAmount",
      "settlement.list-payouts.output.availability.paused_until",
      "settlement.list-payouts.output.next_payout",
      "settlement.list-prepaid-attention.output.kept_funding_fact_actions[].by",
      "settlement.list-support-holds.output.items[].resolution_type",
    ]);
  });
});

describe("nullable confirmation bindings", () => {
  const titleBound = writeTool(
    "synthetic",
    "apply-thing",
    "Apply Thing",
    "Synthetic title-bound write tool.",
    "inventory.manage",
    objectSchema(
      {
        reason: stringProperty("Business reason for the action."),
        idempotencyKey: idempotencyKeyProperty(),
        confirmationText: stringProperty("Exact user or policy confirmation text."),
        note: nullableProperty({ type: "string", description: "Optional note." }),
      },
      ["reason", "idempotencyKey", "confirmationText", "note"],
    ),
    "thing",
    ["Synthetic write."],
  );

  const inputBound: McpToolDescriptor = {
    ...titleBound,
    name: "synthetic.apply-plan",
    title: "Apply Plan",
    inputSchema: objectSchema(
      {
        planFingerprint: stringProperty("Reviewed plan fingerprint."),
        idempotencyKey: idempotencyKeyProperty(),
      },
      ["planFingerprint", "idempotencyKey"],
    ),
    guardrails: guardrails("sensitive", {
      confirmation: { required: true, prompt: "Confirm the plan fingerprint.", matchInputValue: "planFingerprint" },
    }),
  };

  const validate = (...tools: McpToolDescriptor[]) => {
    const service: McpServiceDescriptor = {
      serviceId: "synthetic",
      serviceName: "Synthetic",
      kind: "infrastructure",
      owner: "infrastructure/platform-runtime",
      serviceBoundary: "Synthetic nullable confirmation-binding catalog.",
      tools,
      resources: [],
    };
    return validateMcpServiceCatalog([service], ["synthetic"]);
  };

  const withNullable = (tool: McpToolDescriptor, field: string): McpToolDescriptor => ({
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        [field]: nullableProperty({ type: "string", description: `Nullable ${field}.` }),
      },
    },
  });

  it("accepts nullable inputs that no confirmation binds", () => {
    expect(validate(titleBound, inputBound)).toEqual([]);
  });

  it("rejects a nullable property named by matchInputField", () => {
    expect(validate(withNullable(titleBound, "confirmationText"))).toEqual([
      "synthetic.apply-thing confirmation input 'confirmationText' cannot be nullable.",
    ]);
  });

  it("rejects a nullable property named by matchInputValue", () => {
    expect(validate(withNullable(inputBound, "planFingerprint"))).toEqual([
      "synthetic.apply-plan confirmation input 'planFingerprint' cannot be nullable.",
    ]);
  });
});

function nullableSchemaPaths(schema: Pick<McpJsonSchema, "properties">, path: string): string[] {
  return Object.entries(schema.properties).flatMap(([field, property]) => propertyPaths(property, `${path}.${field}`));
}

function propertyPaths(property: McpJsonSchemaProperty, path: string): string[] {
  return [
    ...(Array.isArray(property.type) ? [path] : []),
    ...(property.anyOf ?? []).flatMap((branch, index) => propertyPaths(branch, `${path}.anyOf[${index}]`)),
    ...(typeof property.additionalProperties === "object"
      ? propertyPaths(property.additionalProperties, `${path}.*`)
      : []),
    ...(property.items ? propertyPaths(property.items, `${path}[]`) : []),
    ...(property.properties ? nullableSchemaPaths({ properties: property.properties }, path) : []),
  ];
}
