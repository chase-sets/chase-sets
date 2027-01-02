import {
  arrayProperty,
  booleanProperty,
  idempotencyKeyProperty,
  integerProperty,
  type McpJsonSchemaProperty,
  mutationInput,
  nullableProperty,
  type McpToolDescriptor,
  type McpServiceDescriptor,
  objectSchema,
  readTool,
  resource,
  service,
  stringProperty,
  writeTool,
} from "@chase-sets/platform-runtime/mcp-contracts/builders";

const opRead = (
  name: string,
  title: string,
  permission: string,
  properties: Parameters<typeof objectSchema>[0] = {},
  required: readonly string[] = [],
  target = name,
) => ({
  ...readTool(
    "catalog",
    name,
    title,
    `Operator ${title.toLowerCase()}.`,
    permission,
    objectSchema(properties, required),
    target,
    [`Use ${title.toLowerCase()} before the next Catalog workflow step.`],
    "operator",
  ),
  availability: "available" as const,
});
// The same choice on preview and confirm: the plan fingerprint covers it.
const importAgainProperty = booleanProperty(
  "True to ask the providers again for sets that are already imported. Without it those sets are skipped and no provider is called. Scrydex spends credits for each set it is asked for again, so check the preview's estimates first.",
);
const writeFields = {
  idempotencyKey: idempotencyKeyProperty(),
  confirmationText: stringProperty("Confirmation text."),
};
const writeRequired = ["idempotencyKey", "confirmationText"] as const;
const opWrite = (
  name: string,
  title: string,
  permission: string,
  properties: Parameters<typeof objectSchema>[0],
  required: readonly string[],
  target = name,
) => ({
  ...writeTool(
    "catalog",
    name,
    title,
    `Operator ${title.toLowerCase()}.`,
    permission,
    objectSchema(properties, required),
    target,
    [`Use ${title.toLowerCase()} after inspecting the current Catalog state.`],
    "sensitive",
    "operator",
  ),
  availability: "available" as const,
});
const unknownObject = (description: string) => ({
  type: "object" as const,
  description,
  additionalProperties: true,
  properties: {},
});
const idempotent = (properties: Parameters<typeof objectSchema>[0]) => ({
  ...properties,
  ...writeFields,
});

const baseCatalogService = service(
  "catalog",
  "Catalog",
  "bounded-contexts/catalog",
  "Categories, dimensions, fields, components, blueprints, and catalog items.",
  "catalog.view",
  ["catalog-item"],
  { packageName: "@chase-sets/catalog" },
);

const itemQuery = {
  search: stringProperty("Catalog Item search term."),
  status: stringProperty("Catalog Item lifecycle status."),
  blueprintId: stringProperty("Filter by Blueprint identifier."),
  tag: stringProperty("Filter by tag."),
  language: stringProperty("Filter by language code."),
  source: stringProperty("Filter by source provider."),
  blueprintState: stringProperty("Filter by Blueprint assignment state."),
  hasImages: stringProperty("Filter by presence of images."),
  hasSourceReferences: stringProperty("Filter by presence of source references."),
  missingRequiredFields: stringProperty("Filter by missing required Fields."),
};
const page = { limit: integerProperty("Page size."), offset: integerProperty("Page offset.") };
const itemId = { catalogItemId: stringProperty("Catalog Item identifier.") };
const itemIds = arrayProperty("Explicit Catalog Item identifiers.", itemId.catalogItemId);
const itemCategory = { categoryId: stringProperty("Category identifier.") };
const itemBlueprint = { blueprintId: stringProperty("Blueprint identifier.") };
const itemField = { fieldId: stringProperty("Field identifier.") };
const requiredItemFields = arrayProperty("Required Field identifiers.", itemField.fieldId);
const itemTags = { tags: arrayProperty("Complete set of tags, or tags to merge.", stringProperty("Tag.")) };
const itemSelection = {
  selection: {
    description: "Select explicit ids or all Catalog Items matching a filter.",
    anyOf: [
      {
        ...objectSchema({ mode: stringProperty("Selection mode.", ["ids"]), ids: itemIds }, ["mode", "ids"]),
        description: "Explicit ids.",
      },
      {
        ...objectSchema(
          {
            mode: stringProperty("Selection mode.", ["filter"]),
            query: { ...objectSchema(itemQuery), description: "Catalog Item filters." },
          },
          ["mode", "query"],
        ),
        description: "Filter selection.",
      },
    ],
  },
};
const itemBulkEdit = {
  ...itemSelection,
  operation: {
    description: "Bulk edit operation with the payload required by its action.",
    anyOf: [
      itemEditOperation(["assignBlueprint"], itemBlueprint),
      itemEditOperation(["assignCategory", "removeCategory"], itemCategory),
      itemEditOperation(["setTags", "mergeTags"], itemTags),
      itemEditOperation(["clearTags"], {}),
    ],
  },
};

function itemEditOperation(
  actions: readonly string[],
  fields: Parameters<typeof objectSchema>[0],
): McpJsonSchemaProperty {
  return {
    ...objectSchema({ action: stringProperty("Bulk edit action.", actions), ...fields }, [
      "action",
      ...Object.keys(fields),
    ]),
    description: actions.join(" or "),
  };
}

const itemLifecycle = { action: stringProperty("Lifecycle action.", ["archive"]), ...itemSelection };
const itemText = {
  ...objectSchema(
    {
      defaultLocale: stringProperty("Default language tag."),
      values: {
        type: "object",
        description: "Text keyed by language tag.",
        additionalProperties: stringProperty("Localized text."),
      },
    },
    ["defaultLocale", "values"],
  ),
  description: "Localized text.",
} as const;
const itemMetadata = {
  languageCode: stringProperty("Catalog Item language code."),
  title: itemText,
  subtitle: nullableProperty({ ...itemText, description: "Localized subtitle; null clears it explicitly." }),
  description: itemText,
};
const itemReference = {
  providerKey: stringProperty("External provider key."),
  externalKey: stringProperty("External reference key."),
};
const promotionTargetReference = {
  ...objectSchema(
    {
      level: stringProperty("Promotion target reference level.", ["item", "product"]),
      providerKey: stringProperty("External provider key."),
      externalKey: stringProperty("External reference key."),
    },
    ["level", "providerKey", "externalKey"],
  ),
  description: "Marketplace reference to detach from the Catalog Item and release from promotion ownership.",
};
const selectedOptions = arrayProperty("Dimension and Option selections.", {
  ...objectSchema(
    { dimensionId: stringProperty("Dimension identifier."), optionId: stringProperty("Option identifier.") },
    ["dimensionId", "optionId"],
  ),
  description: "One selected Option for a Dimension.",
});
const containerItem = { containerCatalogItemId: stringProperty("Container Catalog Item identifier.") };
const containedItem = { containedCatalogItemId: stringProperty("Contained Catalog Item identifier.") };
const containerOptions = {
  ...selectedOptions,
  description:
    "Configured container selection. For the read tool, pass [] for the unconfigured authoring snapshot including its version, or omit to list projected contents.",
};
const jsonValue = { description: "A JSON value (including scalar values, objects, arrays, and null)." };
const itemWrite = (
  name: string,
  title: string,
  properties: Parameters<typeof objectSchema>[0],
  required: readonly string[],
  risk: "sensitive" | "destructive" = "sensitive",
  target = "catalog-item",
) => ({
  ...opWrite(
    name,
    title,
    "catalog.manage",
    { ...properties, ...writeFields, confirmed: booleanProperty("Confirm this exact action.") },
    [...required, ...writeRequired, "confirmed"],
    target,
  ),
  risk,
});
const itemCommand = (
  name: string,
  title: string,
  fields: Parameters<typeof objectSchema>[0] = {},
  required: readonly string[] = [],
  risk?: "sensitive" | "destructive",
) => itemWrite(name, title, { ...itemId, ...fields }, ["catalogItemId", ...required], risk);

const itemTools: readonly McpToolDescriptor[] = [
  opRead("search-items", "Search Catalog Items", "catalog.view", { ...itemQuery, ...page }, [], "catalog-item"),
  opRead("get-item", "Get Catalog Item", "catalog.view", itemId, ["catalogItemId"], "catalog-item"),
  itemCommand("create-item", "Create Catalog Item", itemMetadata, ["title"]),
  itemCommand("revise-item-metadata", "Revise Catalog Item Metadata", itemMetadata, ["title", "subtitle"]),
  {
    ...itemCommand("assign-blueprint", "Assign Blueprint", itemBlueprint, ["blueprintId"]),
    description: "Assign a blueprint. On a published item you can only add choices, and you can't undo the change.",
  },
  itemCommand("assign-category", "Assign Category", itemCategory, ["categoryId"]),
  itemCommand("remove-category", "Remove Category", itemCategory, ["categoryId"], "destructive"),
  itemCommand("set-field-value", "Set Field Value", { ...itemField, value: jsonValue }, ["fieldId", "value"]),
  itemCommand(
    "clear-field-value",
    "Clear Field Value",
    { ...itemField, requiredFieldIds: requiredItemFields },
    ["fieldId"],
    "destructive",
  ),
  itemCommand("set-tags", "Set Tags", itemTags, ["tags"]),
  itemCommand(
    "set-image-urls",
    "Set Image Urls",
    { imageUrls: arrayProperty("Replacement image URLs.", stringProperty("Image URL.")) },
    ["imageUrls"],
  ),
  itemCommand(
    "set-image-fallback",
    "Set Image Fallback",
    {
      imageFallback: {
        ...objectSchema(
          {
            url: stringProperty("Fallback image URL."),
            alt: stringProperty("Alt text; use an empty string for none."),
            usage: stringProperty("Fallback usage.", ["loading-only", "permanent"]),
            variants: {
              type: "object",
              description: "Complete replacement image densities by size; use {} for none.",
              additionalProperties: {
                ...objectSchema({ oneX: stringProperty("1x image URL."), twoX: stringProperty("2x image URL.") }),
                description: "Image URLs for this size.",
              },
            },
          },
          ["url", "alt", "usage", "variants"],
        ),
        description: "Replacement fallback image.",
      },
    },
    ["imageFallback"],
  ),
  itemCommand("clear-image-fallback", "Clear Image Fallback", {}, [], "destructive"),
  itemCommand("link-external-catalog-item-reference", "Link External Catalog Item Reference", itemReference, [
    "providerKey",
    "externalKey",
  ]),
  itemCommand(
    "unlink-external-catalog-item-reference",
    "Unlink External Catalog Item Reference",
    itemReference,
    ["providerKey", "externalKey"],
    "destructive",
  ),
  itemCommand(
    "link-external-product-reference",
    "Link External Product Reference",
    {
      ...itemReference,
      selectedOptions: {
        ...selectedOptions,
        description: "Complete replacement selections; use [] for an unconfigured Product.",
      },
    },
    ["providerKey", "externalKey", "selectedOptions"],
  ),
  itemCommand(
    "unlink-external-product-reference",
    "Unlink External Product Reference",
    itemReference,
    ["providerKey", "externalKey"],
    "destructive",
  ),
  itemCommand(
    "detach-promotion-target-reference",
    "Detach Promotion Target Reference",
    { references: arrayProperty("References to detach; at most 50.", promotionTargetReference) },
    ["references"],
    "destructive",
  ),
  itemCommand("publish-item", "Publish Catalog Item", {
    expectedVersion: {
      description: "Expected stream version: a non-negative integer, any, or no_stream.",
      anyOf: [integerProperty("Stream version."), stringProperty("Stream version policy.", ["any", "no_stream"])],
    },
    blueprintIsActive: booleanProperty("Legacy client hint; publication verifies the current Blueprint on the server."),
    requiredFieldIds: {
      ...requiredItemFields,
      description: "Legacy client hints; publication verifies required Fields on the server.",
    },
  }),
  itemCommand("archive-item", "Archive Catalog Item", {}, [], "destructive"),
  itemCommand("remove-draft-item", "Remove Draft Catalog Item", {}, [], "destructive"),
  opRead(
    "preview-bulk-publish-catalog-items",
    "Preview Bulk Publish Catalog Items",
    "catalog.manage",
    itemSelection,
    ["selection"],
    "catalog-item",
  ),
  itemWrite("confirm-bulk-publish-catalog-items", "Confirm Bulk Publish Catalog Items", { itemIds }, ["itemIds"]),
  opRead(
    "preview-bulk-catalog-item-lifecycle",
    "Preview Bulk Catalog Item Lifecycle",
    "catalog.manage",
    itemLifecycle,
    ["action", "selection"],
    "catalog-item",
  ),
  itemWrite(
    "confirm-bulk-catalog-item-lifecycle",
    "Confirm Bulk Catalog Item Lifecycle",
    itemLifecycle,
    ["action", "selection"],
    "destructive",
  ),
  opRead(
    "preview-bulk-catalog-item-edit",
    "Preview Bulk Catalog Item Edit",
    "catalog.manage",
    itemBulkEdit,
    ["operation", "selection"],
    "catalog-item",
  ),
  itemWrite("confirm-bulk-catalog-item-edit", "Confirm Bulk Catalog Item Edit", itemBulkEdit, [
    "operation",
    "selection",
  ]),
  opRead(
    "list-fields",
    "List Fields",
    "catalog.view",
    {
      search: stringProperty("Field search term."),
      status: stringProperty("Field lifecycle status."),
      valueType: stringProperty("Field value type."),
      filterable: stringProperty("Filter by filterable behavior."),
      searchable: stringProperty("Filter by searchable behavior."),
      sortable: stringProperty("Filter by sortable behavior."),
      ...page,
    },
    [],
    "field",
  ),
  opRead(
    "list-reference-records",
    "List Reference Records",
    "catalog.view",
    {
      search: stringProperty("Reference Record search term."),
      status: stringProperty("Reference Record lifecycle status."),
      typeKey: stringProperty("Reference Type key."),
      relationshipType: stringProperty("Relationship type."),
      relatedReferenceId: stringProperty("Related Reference Record identifier."),
      attributeKey: stringProperty("Attribute key."),
      attributeValue: stringProperty("Attribute value."),
      ...page,
    },
    [],
    "reference-record",
  ),
  opRead("list-product-content-types", "List Product Content Types", "catalog.view"),
  opRead("list-product-content-inclusion-policies", "List Product Content Inclusion Policies", "catalog.view"),
  opRead(
    "list-product-contents-for-container",
    "List Product Contents For Container",
    "catalog.view",
    {
      ...containerItem,
      containerSelectedOptions: containerOptions,
    },
    ["containerCatalogItemId"],
    "product-contents",
  ),
  opRead(
    "list-product-containers-for-contained",
    "List Product Containers For Contained",
    "catalog.view",
    containedItem,
    ["containedCatalogItemId"],
    "product-contents",
  ),
  itemWrite(
    "replace-product-contents",
    "Replace Product Contents",
    {
      ...containerItem,
      containerSelectedOptions: containerOptions,
      expectedVersion: integerProperty("Version from the Product Contents authoring snapshot."),
      lines: arrayProperty("Complete replacement line set; [] removes all lines.", {
        ...objectSchema(
          {
            containedCatalogItemId: nullableProperty({
              type: "string",
              description: "Contained Catalog Item identifier.",
            }),
            containedSelectedOptions: selectedOptions,
            quantity: nullableProperty({ type: "number", description: "Line quantity; defaults to 1." }),
            contentTypeId: stringProperty("Product Content Type identifier."),
            inclusionPolicyId: nullableProperty({
              type: "string",
              description: "Product Content Inclusion Policy identifier.",
            }),
            provenance: {
              type: "object",
              description: "Provenance keys mapped to JSON values.",
              additionalProperties: true,
            },
          },
          ["contentTypeId"],
        ),
        description: "Product Contents line.",
      }),
    },
    ["containerCatalogItemId", "expectedVersion", "lines"],
    "sensitive",
    "product-contents",
  ),
];

const blueprintQuery = {
  search: stringProperty("Blueprint search term."),
  status: stringProperty("Blueprint lifecycle status."),
  hasComponents: stringProperty("Filter by component presence: true or false."),
  hasFieldRules: stringProperty("Filter by field-rule presence: true or false."),
  hasDimensionRules: stringProperty("Filter by dimension-rule presence: true or false."),
};
const blueprintId = { blueprintId: stringProperty("Blueprint identifier.") };
const localizedText = {
  ...objectSchema({ defaultLocale: stringProperty("Default locale."), values: unknownObject("Text by locale.") }, [
    "defaultLocale",
    "values",
  ]),
  description: "Localized text map.",
};
const blueprintMetadata = { key: stringProperty("Blueprint key."), name: localizedText, description: localizedText };
const blueprintSelection = {
  ...objectSchema(
    {
      mode: stringProperty("Selection mode.", ["ids", "filter"]),
      ids: arrayProperty("Explicit Blueprint identifiers.", stringProperty("Blueprint identifier.")),
      query: { ...objectSchema(blueprintQuery), description: "Matching Blueprints; incomplete scans fail visibly." },
    },
    ["mode"],
  ),
  description: "ids mode requires ids; filter mode requires query. Branches are exclusive.",
};
const blueprintBulk = {
  action: stringProperty("Lifecycle action.", ["publish", "deprecate", "archive"]),
  selection: blueprintSelection,
};
const blueprintWrite = (
  name: string,
  title: string,
  properties: Parameters<typeof objectSchema>[0] = {},
  required: readonly string[] = [],
  risk: "sensitive" | "destructive" = "sensitive",
) => ({
  ...opWrite(
    name,
    title,
    "catalog.manage",
    {
      ...blueprintId,
      ...properties,
      ...writeFields,
      confirmed: booleanProperty("Confirm this exact action."),
    },
    ["blueprintId", ...required, ...writeRequired],
    "blueprint",
  ),
  risk,
});

const blueprintTools: readonly McpToolDescriptor[] = [
  opRead(
    "list-blueprints",
    "List Blueprints",
    "catalog.view",
    {
      ...blueprintQuery,
      limit: { type: "number", description: "Original list page limit." },
      offset: { type: "number", description: "Original list page offset." },
    },
    [],
    "blueprint",
  ),
  opRead("get-blueprint", "Get Blueprint", "catalog.view", blueprintId, ["blueprintId"], "blueprint"),
  opRead(
    "get-authoring-job",
    "Get Authoring Job",
    "catalog.view",
    { jobId: stringProperty("Authoring job identifier.") },
    ["jobId"],
    "authoring-job",
  ),
  opRead(
    "preview-bulk-blueprint-lifecycle",
    "Preview Bulk Blueprint Lifecycle",
    "catalog.manage",
    blueprintBulk,
    ["action", "selection"],
    "blueprint",
  ),
  {
    ...opWrite(
      "confirm-bulk-blueprint-lifecycle",
      "Confirm Bulk Blueprint Lifecycle",
      "catalog.manage",
      {
        ...blueprintBulk,
        ...writeFields,
        confirmed: booleanProperty("Confirm this exact action."),
      },
      ["action", "selection", ...writeRequired],
      "blueprint",
    ),
    risk: "destructive",
  },
  blueprintWrite("create-blueprint", "Create Blueprint", blueprintMetadata, ["key", "name"]),
  blueprintWrite("revise-blueprint", "Revise Blueprint", blueprintMetadata, ["key", "name"]),
  blueprintWrite("attach-component", "Attach Component", { componentId: stringProperty("Component identifier.") }, [
    "componentId",
  ]),
  blueprintWrite(
    "detach-component",
    "Detach Component",
    { componentId: stringProperty("Component identifier.") },
    ["componentId"],
    "destructive",
  ),
  blueprintWrite(
    "set-blueprint-fields",
    "Set Blueprint Fields",
    {
      fieldRules: arrayProperty("Blueprint field rules.", {
        ...objectSchema(
          { fieldId: stringProperty("Field identifier."), required: booleanProperty("Whether the field is required.") },
          ["fieldId", "required"],
        ),
        description: "A field rule.",
      }),
    },
    ["fieldRules"],
  ),
  blueprintWrite(
    "set-blueprint-dimensions",
    "Set Blueprint Dimensions",
    {
      dimensionRules: arrayProperty("Blueprint dimension rules.", {
        ...objectSchema(
          {
            dimensionId: stringProperty("Dimension identifier."),
            required: booleanProperty("Whether the dimension is required."),
            allowedOptionIds: arrayProperty("Allowed options.", stringProperty("Option identifier.")),
            appliesWhen: arrayProperty("Conditional dimension applicability.", {
              ...objectSchema(
                {
                  dimensionId: stringProperty("Condition dimension identifier."),
                  optionIds: arrayProperty("Condition options.", stringProperty("Option identifier.")),
                },
                ["dimensionId", "optionIds"],
              ),
              description: "An applicability clause.",
            }),
          },
          ["dimensionId", "required", "allowedOptionIds"],
        ),
        description: "A dimension rule.",
      }),
    },
    ["dimensionRules"],
  ),
  blueprintWrite(
    "set-blueprint-product-resolution-rules",
    "Set Blueprint Product Resolution Rules",
    {
      canonicalDimensionOrder: arrayProperty("Canonical dimension order.", stringProperty("Dimension identifier.")),
    },
    ["canonicalDimensionOrder"],
  ),
  blueprintWrite("publish-blueprint", "Publish Blueprint"),
  blueprintWrite("deprecate-blueprint", "Deprecate Blueprint"),
  blueprintWrite("archive-blueprint", "Archive Blueprint", {}, [], "destructive"),
];

const inches = (what: string) => ({
  type: "number" as const,
  description: `${what} of one unit in inches, above zero.`,
});
const measureProfileId = {
  profileId: stringProperty("Product Measure Profile identifier, with the prefix pmp_."),
};
const acceptedProfileIds = {
  acceptedProfileIds: arrayProperty(
    "The other profiles that may give items to this one or take them, as the preview names them under moves. Without it such a change is refused.",
    stringProperty("Product Measure Profile identifier."),
  ),
};
const measureProfileMatches = {
  matchBlueprintId: nullableProperty({ type: "string", description: "Blueprint of the items; null for any." }),
  matchCategoryIds: arrayProperty("Categories an item must all be in.", stringProperty("Category identifier.")),
  matchFieldValues: arrayProperty("Text values an item must all record in its Fields.", {
    ...objectSchema({ fieldId: stringProperty("Field identifier."), value: stringProperty("Exact stored value.") }, [
      "fieldId",
      "value",
    ]),
    description: "One Field and its value.",
  }),
  matchSelectedOptions: arrayProperty("Options a Product must all have selected.", selectedOptions.items!),
  precedence: integerProperty("The lowest matching precedence gives a Product its size; 100 when left out."),
};
const measureProfileValues = {
  name: stringProperty("Name operators see."),
  unitLengthInches: inches("Length"),
  unitWidthInches: inches("Width"),
  unitHeightInches: inches("Height or thickness"),
  unitWeightOunces: { type: "number" as const, description: "Weight of one unit in ounces, above zero." },
  physicalFlags: arrayProperty(
    "Physical properties; [] for none.",
    stringProperty("Physical Flag.", ["rigid", "bendable", "metal", "jumbo", "irregular"]),
  ),
  stackBehavior: stringProperty("How several units pack together.", [
    "stackable-thickness",
    "stackable-height",
    "non-stackable",
  ]),
  confidence: stringProperty("How the size and weight are known: measured, or stated by the maker or a provider.", [
    "measured",
    "provider",
  ]),
};
const measureProfileFields = { ...measureProfileValues, ...measureProfileMatches, ...acceptedProfileIds };
const measureProfileTools: readonly McpToolDescriptor[] = [
  opRead(
    "list-product-measure-profiles",
    "List Product Measure Profiles",
    "catalog.view",
    {},
    [],
    "product-measure-profile",
  ),
  opRead(
    "preview-product-measure-profile",
    "Preview Product Measure Profile",
    "catalog.manage",
    {
      action: stringProperty("The change to preview.", ["create", "revise", "archive"]),
      ...measureProfileId,
      key: stringProperty("Key, for a create."),
      ...measureProfileFields,
    },
    ["action", "profileId"],
    "product-measure-profile",
  ),
  itemWrite(
    "create-product-measure-profile",
    "Create Product Measure Profile",
    {
      ...measureProfileId,
      key: stringProperty("Lowercase key with hyphens. It cannot change later."),
      ...measureProfileFields,
    },
    ["profileId", "key", ...Object.keys(measureProfileValues)],
    "sensitive",
    "product-measure-profile",
  ),
  itemWrite(
    "revise-product-measure-profile",
    "Revise Product Measure Profile",
    { ...measureProfileId, ...measureProfileFields },
    ["profileId"],
    "sensitive",
    "product-measure-profile",
  ),
  itemWrite(
    "archive-product-measure-profile",
    "Archive Product Measure Profile",
    { ...measureProfileId, ...acceptedProfileIds },
    ["profileId"],
    "destructive",
    "product-measure-profile",
  ),
];

const categoryQuery = {
  search: stringProperty("Category key or name search term."),
  status: stringProperty("Category lifecycle status."),
  parentCategoryId: stringProperty("Filter by parent Category identifier."),
  hierarchy: stringProperty("Category hierarchy filter: root or child."),
};
const categoryId = { categoryId: stringProperty("Category identifier.") };
const categoryMetadata = {
  key: stringProperty("Category key."),
  name: localizedText,
  description: localizedText,
  parentCategoryId: nullableProperty({
    type: "string",
    description: "Parent Category identifier; null for a root Category.",
  }),
  displayOrder: integerProperty("Category display order (signed 32-bit integer)."),
};
const categoryBulk = {
  action: stringProperty("Lifecycle action.", ["publish", "deprecate", "archive"]),
  selection: {
    ...objectSchema(
      {
        mode: stringProperty("Selection mode.", ["ids", "filter"]),
        ids: arrayProperty("Explicit Category identifiers.", categoryId.categoryId),
        query: { ...objectSchema(categoryQuery), description: "Matching Categories; incomplete scans fail visibly." },
      },
      ["mode"],
    ),
    description: "ids mode requires ids; filter mode requires query. Branches are exclusive.",
  },
} as const;
const categoryWrite = (
  name: string,
  title: string,
  properties: Parameters<typeof objectSchema>[0],
  required: readonly string[],
  risk: "sensitive" | "destructive" = "sensitive",
) => ({
  ...opWrite(
    name,
    title,
    "catalog.manage",
    { ...properties, ...writeFields, confirmed: booleanProperty("Confirm this exact action.") },
    [...required, ...writeRequired],
    "category",
  ),
  risk,
});

const categoryTools: readonly McpToolDescriptor[] = [
  opRead(
    "list-categories",
    "List Categories",
    "catalog.view",
    {
      ...categoryQuery,
      limit: { type: "number", description: "Category page size (default 50, maximum 500)." },
      offset: { type: "number", description: "Category page offset (default 0, maximum 10000)." },
    },
    [],
    "category",
  ),
  opRead("get-category", "Get Category", "catalog.view", categoryId, ["categoryId"], "category"),
  opRead(
    "preview-bulk-category-lifecycle",
    "Preview Bulk Category Lifecycle",
    "catalog.manage",
    categoryBulk,
    ["action", "selection"],
    "category",
  ),
  categoryWrite(
    "confirm-bulk-category-lifecycle",
    "Confirm Bulk Category Lifecycle",
    categoryBulk,
    ["action", "selection"],
    "destructive",
  ),
  categoryWrite("create-category", "Create Category", { ...categoryId, ...categoryMetadata }, [
    "categoryId",
    "key",
    "name",
  ]),
  categoryWrite("revise-category", "Revise Category", { ...categoryId, ...categoryMetadata }, [
    "categoryId",
    "key",
    "name",
    "description",
    "parentCategoryId",
  ]),
  categoryWrite("publish-category", "Publish Category", categoryId, ["categoryId"]),
  categoryWrite("deprecate-category", "Deprecate Category", categoryId, ["categoryId"]),
  categoryWrite("archive-category", "Archive Category", categoryId, ["categoryId"], "destructive"),
];

const tools: readonly McpToolDescriptor[] = [
  ...blueprintTools,
  ...measureProfileTools,
  ...categoryTools,
  opRead(
    "list-provider-refresh-schedules",
    "List Provider Refresh Schedules",
    "catalog.view",
    {},
    [],
    "provider-refresh-schedule",
  ),
  opWrite(
    "run-provider-refresh",
    "Run Provider Refresh",
    "catalog.manage",
    { providerKey: stringProperty("Provider key."), ...writeFields },
    ["providerKey", ...writeRequired],
    "provider-refresh",
  ),
  opWrite(
    "pause-provider-refresh",
    "Pause Provider Refresh",
    "catalog.manage",
    { providerKey: stringProperty("Provider key."), reason: stringProperty("Reason for pausing."), ...writeFields },
    ["providerKey", ...writeRequired],
    "provider-refresh-schedule",
  ),
  opWrite(
    "resume-provider-refresh",
    "Resume Provider Refresh",
    "catalog.manage",
    { providerKey: stringProperty("Provider key."), ...writeFields },
    ["providerKey", ...writeRequired],
    "provider-refresh-schedule",
  ),
  opRead(
    "list-scope-observations",
    "List Scope Observations",
    "catalog.view",
    {
      providerKey: stringProperty("Provider key."),
      unitKey: stringProperty("Provider unit key."),
      scopeKind: stringProperty("Scope kind."),
      limit: integerProperty("Result limit."),
    },
    [],
    "provider-scope-observation",
  ),
  opRead(
    "list-scope-record-proposals",
    "List Scope Record Proposals",
    "catalog.view",
    {
      reviewStatus: stringProperty("Proposal review status."),
      productDomain: stringProperty("Product domain."),
      scopeKind: stringProperty("Scope kind."),
      search: stringProperty("Words that must all be in the name or the set code."),
      limit: integerProperty("Page size."),
      offset: integerProperty("Page offset."),
    },
    [],
    "scope-record-proposal",
  ),
  opWrite(
    "create-scopes-from-proposals",
    "Create Scopes From Proposals",
    "catalog.manage",
    {
      proposals: arrayProperty("1 to 50 different proposals to create Scope Records from.", {
        ...objectSchema(
          {
            proposalId: stringProperty("Scope Record proposal identifier."),
            officialSetCode: stringProperty("Official set code, only when the proposal has none. Replaces TCGdex's."),
            releaseDate: stringProperty(
              "Release date (YYYY-MM-DD), only when the proposal has none. Replaces TCGdex's.",
            ),
          },
          ["proposalId"],
        ),
        description: "A proposal and the facts it lacks.",
      }),
      ...writeFields,
    },
    ["proposals", ...writeRequired],
    "scope-record-proposal",
  ),
  opWrite(
    "create-reference-record",
    "Create Reference Record",
    "catalog.manage",
    {
      referenceRecordId: stringProperty("Reference Record identifier."),
      typeKey: stringProperty("Reference Type key."),
      key: stringProperty("Stable Reference Record key."),
      name: unknownObject("Localized name map."),
      description: unknownObject("Localized description map."),
      attributes: unknownObject("Reference attributes."),
      relationships: arrayProperty("Relationships.", unknownObject("Relationship.")),
      ...writeFields,
    },
    ["referenceRecordId", "typeKey", "key", "name", ...writeRequired],
    "reference-record",
  ),
  opWrite(
    "publish-reference-record",
    "Publish Reference Record",
    "catalog.manage",
    { referenceRecordId: stringProperty("Reference Record identifier."), ...writeFields },
    ["referenceRecordId", ...writeRequired],
    "reference-record",
  ),
  opWrite(
    "set-reference-artwork",
    "Set Reference Artwork",
    "catalog.manage",
    {
      referenceRecordId: stringProperty("Reference Record identifier of the set or game."),
      logo: nullableProperty({
        type: "string",
        description: "Address of the logo at Scrydex. Leave it out to keep the logo, or send null to remove it.",
      }),
      symbol: nullableProperty({
        type: "string",
        description: "Address of the symbol at Scrydex. Leave it out to keep the symbol, or send null to remove it.",
      }),
      ...writeFields,
    },
    ["referenceRecordId", ...writeRequired],
    "reference-record",
  ),
  opRead(
    "list-scope-records",
    "List Scope Records",
    "catalog.view",
    {
      search: stringProperty("Name search."),
      productDomain: stringProperty("Product domain."),
      scopeKind: stringProperty("Scope kind."),
      status: stringProperty("Lifecycle status."),
      referenceRecordId: stringProperty("Reference Record identifier."),
      limit: integerProperty("Page size."),
      offset: integerProperty("Page offset."),
    },
    [],
    "scope-record",
  ),
  opRead(
    "get-scope-record",
    "Get Scope Record",
    "catalog.view",
    { scopeRecordId: stringProperty("Scope Record identifier.") },
    ["scopeRecordId"],
    "scope-record",
  ),
  opRead(
    "get-scope-mapping-inbox",
    "Get Scope Mapping Inbox",
    "catalog.view",
    { productDomain: stringProperty("Product domain."), limit: integerProperty("Result limit.") },
    [],
    "provider-scope-mapping",
  ),
  opRead(
    "get-scope-coverage",
    "Get Scope Coverage",
    "catalog.view",
    { scopeRecordId: stringProperty("Scope Record identifier.") },
    ["scopeRecordId"],
    "scope-coverage",
  ),
  opWrite(
    "propose-scope-mapping",
    "Propose Scope Mapping",
    "catalog.manage",
    {
      scopeRecordId: stringProperty("Scope Record identifier."),
      providerKey: stringProperty("Provider key."),
      unitKey: stringProperty("Provider unit key."),
      coordinates: unknownObject("Provider coordinates."),
      confidence: stringProperty("Confidence tier."),
      autoAccept: booleanProperty("Accept after proposing."),
      reason: stringProperty("Acceptance reason."),
      ...writeFields,
    },
    ["scopeRecordId", "providerKey", "unitKey", ...writeRequired],
    "provider-scope-mapping",
  ),
  opWrite(
    "review-scope-mappings",
    "Review Scope Mappings",
    "catalog.manage",
    {
      intent: stringProperty("accept, reject, or revoke."),
      mappingIds: arrayProperty("Mapping identifiers.", stringProperty("Mapping identifier.")),
      reason: stringProperty("Required for reject and revoke."),
      ...writeFields,
    },
    ["intent", "mappingIds", ...writeRequired],
    "provider-scope-mapping",
  ),
  opRead(
    "preview-scope-sync-batch",
    "Preview Scope Sync Batch",
    "catalog.manage",
    {
      selection: unknownObject("Scope Sync selection."),
      budget: unknownObject("Scope Sync budget."),
      importAgain: importAgainProperty,
    },
    ["selection"],
    "scope-sync-batch-preview",
  ),
  {
    ...opWrite(
      "confirm-scope-sync-batch",
      "Confirm Scope Sync Batch",
      "catalog.manage",
      {
        selection: unknownObject("Scope Sync selection."),
        budget: unknownObject("Scope Sync budget."),
        importAgain: importAgainProperty,
        planFingerprint: stringProperty("Exact preview plan fingerprint."),
        previewedAt: stringProperty(
          "The preview's resolvedAt, unchanged. Required with importAgain: one preview starts at most one batch, so a repeated confirm returns that batch. To import again once more, preview again.",
        ),
        ...writeFields,
        confirmationText: stringProperty("Must equal planFingerprint."),
      },
      ["selection", "planFingerprint", ...writeRequired],
      "scope-sync-batch",
    ),
    guardrails: {
      confirmation: {
        required: true,
        prompt: "Confirm the exact plan fingerprint.",
        matchInputValue: "planFingerprint",
      },
      idempotencyKey: "required",
      idempotencyAuthority: "platform",
      dryRunSupported: true,
      notes: ["Confirm only a fresh preview fingerprint."],
    },
  },
  opRead(
    "get-scope-sync-batch",
    "Get Scope Sync Batch",
    "catalog.view",
    { batchId: stringProperty("Scope Sync Batch identifier.") },
    ["batchId"],
    "scope-sync-batch",
  ),
  opRead(
    "list-source-observations",
    "List Source Observations",
    "catalog.view",
    {
      search: stringProperty("Search."),
      status: stringProperty("Review status."),
      provider: stringProperty("Provider."),
      language: stringProperty("Language."),
      productLineId: stringProperty("Product line id."),
      seriesId: stringProperty("Series id."),
      setId: stringProperty("Set id."),
      expansionId: stringProperty("Expansion id."),
      limit: integerProperty("Page size."),
      offset: integerProperty("Page offset."),
    },
    [],
    "source-observation",
  ),
  opRead(
    "list-merge-candidate-bulk-jobs",
    "List Merge Candidate Bulk Jobs",
    "catalog.view",
    { scopeRecordId: stringProperty("Scope Record identifier.") },
    ["scopeRecordId"],
    "merge-candidate-bulk-job",
  ),
  opWrite(
    "cancel-merge-candidate-bulk-job",
    "Cancel Merge Candidate Bulk Job",
    "catalog.manage",
    idempotent({ jobId: stringProperty("Merge candidate bulk job identifier.") }),
    ["jobId", ...writeRequired],
    "merge-candidate-bulk-job",
  ),
  opWrite(
    "cancel-scope-sync-batch",
    "Cancel Scope Sync Batch",
    "catalog.manage",
    idempotent({ batchId: stringProperty("Scope Sync Batch identifier.") }),
    ["batchId", ...writeRequired],
    "scope-sync-batch",
  ),
  opWrite(
    "resume-scope-sync-batch",
    "Resume Scope Sync Batch",
    "catalog.manage",
    idempotent({ batchId: stringProperty("Scope Sync Batch identifier.") }),
    ["batchId", ...writeRequired],
    "scope-sync-batch",
  ),
  opWrite(
    "retry-scope-sync-unit",
    "Retry Scope Sync Unit",
    "catalog.manage",
    idempotent({
      batchId: stringProperty("Scope Sync Batch identifier."),
      scopeRecordId: stringProperty("Scope Record identifier."),
    }),
    ["batchId", "scopeRecordId", ...writeRequired],
    "scope-sync-batch-unit",
  ),
];

const workflowGuidance: Readonly<Record<string, string>> = {
  "catalog.preview-product-measure-profile":
    "Show what creating, revising or archiving a Product Measure Profile would do, without saving: how many active items it matches, which gain or lose a size, which other profiles match the same Products, and which items would move between profiles.",
  "catalog.create-product-measure-profile":
    "Give the Products that match a Blueprint, Categories, Field values or Options a size and weight, so they can be listed and shipped. Use only a size that was measured or that the maker states. Preview it first. Published items get the size within minutes.",
  "catalog.revise-product-measure-profile":
    "Change what a Product Measure Profile matches or its size and weight. Fields left out stay as they are; a new size needs its confidence. Orders and Listings keep the size they recorded. Preview it first.",
  "catalog.archive-product-measure-profile":
    "Stop using a Product Measure Profile. Items no other profile matches lose their size and can no longer be listed. An archived profile does not come back. Preview it first.",
  "catalog.publish-reference-record":
    "Publish a Reference Record. The Catalog Scope Record appears after projection; poll catalog.get-scope-record before mapping it.",
  "catalog.set-reference-artwork":
    "Set the logo and symbol of a set or game. Catalog downloads each picture from Scrydex and keeps its own copy. Look at the picture first: for some sets Scrydex has the logo of the game.",
  "catalog.create-scopes-from-proposals":
    "Create and publish a Scope Record from each proposal and accept its own provider mappings. TCGdex is asked for a Pokemon set's missing date and code. The answer names what happened to each; send the same proposals again with a new idempotencyKey to finish any that failed or did not start. New Scope Records appear after projection.",
  "catalog.propose-scope-mapping":
    "Propose a Provider Scope Mapping. With autoAccept it also replaces a mapping that was already decided; the answer says whether anything changed (changed, replaced) and how many Items of the scope hold a product id from the provider (itemsWithProductId). Syncing does not change those ids. If the old mapping named the wrong set, unlink the wrong ids before syncing again. The mapping projection may lag; poll catalog.get-scope-coverage before previewing the Scope Sync Batch.",
  "catalog.cancel-scope-sync-batch":
    "Cancel a Scope Sync Batch. This stops its imports, not candidate promotions; stop those with catalog.cancel-merge-candidate-bulk-job.",
  "catalog.list-merge-candidate-bulk-jobs":
    "List the bulk promotions and deferrals of merge candidates you started in a scope that are queued, running, failed or cancelled.",
  "catalog.cancel-merge-candidate-bulk-job":
    "Stop a bulk promotion or deferral of merge candidates you started. The candidate in progress finishes, no later one starts, and nothing already done is undone. A cancelled job never resumes; start a new job to do the rest.",
};
const toolsWithWorkflowGuidance = tools.map((tool) => {
  const description = workflowGuidance[tool.name];
  return description ? { ...tool, description } : tool;
});

export const catalogService = {
  ...baseCatalogService,
  tools: [...itemTools, ...toolsWithWorkflowGuidance],
  resources: [
    resource(
      "catalog",
      "chase-sets://catalog/items/{catalogItemId}",
      "Catalog Item",
      "Canonical item facts and public merchandising state.",
      "catalog.view",
      ["Use as the source of truth for product identity."],
    ),
  ],
} as const satisfies McpServiceDescriptor;
