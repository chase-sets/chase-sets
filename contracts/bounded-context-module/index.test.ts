import { describe, expect, it, vi } from "vitest";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import {
  buildEventReactionsFromManifest,
  buildEventSubscriptionsFromManifest,
  defineBoundedContextManifest,
  defineEventReactionHandlers,
  defineEventSubscriptionHandlers,
  defineBoundedContextModule,
  normalizeContextManifest,
  type BcApiEntry,
  type BcContextManifest,
  type BcShellContribution,
  type BcShellContributionItem,
  type BcEventReactionDeclaration,
  type BcEventReactionHandlerRegistrations,
  type BcEventSubscriptionHandler,
  type BcEventSubscriptionHandlerRegistrations,
} from "./index";

const NO_API_ENTRIES: readonly BcApiEntry[] = [];

describe("named host port deferral declarations", () => {
  const subscription = {
    sourceContextName: "source",
    projectionName: "facts",
    subscriptionVersion: 1,
    projectionHandlerSetNames: ["facts"],
    deferUntilHostPort: "activation",
  };
  const manifest = {
    contextName: "target",
    apiBasePath: "/target",
    streamPrefix: "target.",
    hostPorts: [{ portName: "activation" }],
    eventSubscriptions: [subscription],
  };
  const moduleInput = { manifest, schemaSql: "", createServices: () => ({}), buildApis: () => [] };

  it("carries the declared port and resolver without evaluating it during module definition", () => {
    const hasHostPort = vi.fn(() => false);
    const module = defineBoundedContextModule({ ...moduleInput, hasHostPort });
    expect(module.hostPorts).toEqual(manifest.hostPorts);
    expect(module.eventSubscriptions?.[0]?.deferUntilHostPort).toBe("activation");
    expect(module.hasHostPort).toBe(hasHostPort);
    expect(hasHostPort).not.toHaveBeenCalled();
  });

  it.each(["", "unknown", " activation "])("rejects invalid or unknown port '%s'", (deferUntilHostPort) => {
    expect(() =>
      normalizeContextManifest({ ...manifest, eventSubscriptions: [{ ...subscription, deferUntilHostPort }] }),
    ).toThrow(/deferUntilHostPort/);
  });

  it("rejects a declaration without a resolver", () => {
    expect(() => defineBoundedContextModule(moduleInput)).toThrow("no hasHostPort resolver");
  });
});

describe("shell contribution contract", () => {
  const base = {
    key: "account",
    label: "Account",
    icon: "user",
    order: 1,
    visibility: "always",
    requiredPermissions: [],
  } as const;
  it("accepts legacy href/groups and additive route/action declarations", () => {
    const legacy = [
      { ...base, href: "/account" },
      { ...base, children: [{ ...base, href: "/account" }] },
    ] satisfies BcShellContributionItem[];
    const action = {
      ...base,
      activation: "action",
      deployable: "marketplace-web",
      slot: "account-menu",
      parentKey: "menu",
      placement: "utility",
      packingPriority: 20,
      excludedRoleKeys: ["suspended"],
      badge: { valueKey: "unread", max: 99, hideWhenEmptyForSignedOut: true },
    } satisfies BcShellContribution;
    const route = {
      ...base,
      activation: "route",
      href: "/account",
      activePathPatterns: ["/profile"],
    } satisfies BcShellContributionItem;
    expect(legacy).toHaveLength(2);
    expect(action.activation).toBe("action");
    expect(route.activePathPatterns).toEqual(["/profile"]);
  });
  it("makes explicit actions and routes disjoint at compile time", () => {
    // @ts-expect-error An action has no href.
    const hrefAction: BcShellContributionItem = { ...base, activation: "action", href: "/account" };
    // @ts-expect-error Even empty action children are prohibited.
    const childAction: BcShellContributionItem = { ...base, activation: "action", children: [] };
    // @ts-expect-error Actions do not participate in path matching.
    const activeAction: BcShellContributionItem = { ...base, activation: "action", activePathPatterns: ["/account"] };
    // @ts-expect-error Explicit routes must be href leaves.
    const routeGroup: BcShellContributionItem = { ...base, activation: "route", href: "/account", children: [] };
    expect([hrefAction, childAction, activeAction, routeGroup]).toHaveLength(4);
  });
});

const manifest: BcContextManifest = {
  contextName: "inventory",
  apiBasePath: "/api/inventory",
  streamPrefix: "inventory.",
  apiMounts: [
    {
      mountPath: "/api/inventory",
      kind: "primary",
      requiresAuth: true,
    },
  ],
  anonymousRoutes: [
    {
      routePath: "/api/inventory/public",
      methods: ["GET"],
    },
  ],
  mcpCapabilities: {
    tools: [{ name: "inventory.list-import-sources", ownerSlice: "import-batches" }],
    resources: [
      {
        uriTemplate: "chase-sets://inventory/{accountId}/import-batches/{batchId}",
        ownerSlice: "import-batches",
      },
    ],
  },
  eventSubscriptions: [
    {
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 2,
      projectionHandlerSetNames: ["inventory-catalog-item-projection"],
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 25,
      checkpointBatchSize: 1,
      projectionTransactionTimeoutMs: 120_000,
      projectionStatementTimeoutMs: 120_000,
      order: 10,
    },
  ],
  projectionGroups: [
    {
      projectionName: "inventory-catalog-item-projection",
      sourceContextNames: ["catalog"],
      ownedTables: ["inventory_catalog_items"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
  ],
  eventReactions: [
    {
      sourceContextName: "ordering",
      reactionName: "inventory-order-reservation-workflow",
      subscriptionVersion: 1,
      reactionHandlerSetNames: ["inventory-order-reservation-workflow"],
      sourceContextMount: "when-mounted",
      eventTypes: ["ordering.order.created"],
      order: 20,
    },
  ],
};

describe("buildEventSubscriptionsFromManifest", () => {
  it("copies manifest declaration fields and attaches handlers", () => {
    const handler = vi.fn(async () => undefined);
    const subscriptions = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => ({
          "catalog.catalog-item.published": handler,
        }),
      },
    });

    expect(subscriptions).toEqual([
      {
        subscriptionName: "inventory.catalog-item-projection",
        handlerKind: "projection",
        sourceContextName: "catalog",
        projectionName: "inventory-catalog-item-projection",
        subscriptionVersion: 2,
        handlers: {
          "catalog.catalog-item.published": handler,
        },
        eventTypes: ["catalog.catalog-item.published"],
        streamPrefixes: ["catalog.item-"],
        errorPolicy: undefined,
        batchSize: 25,
        checkpointBatchSize: 1,
        projectionTransactionTimeoutMs: 120_000,
        projectionStatementTimeoutMs: 120_000,
        order: 10,
      },
    ]);
  });

  it("builds a handlerless subscription for the native projection host and refuses handlers for it", () => {
    const declaration = {
      sourceContextName: "catalog",
      projectionName: "inventory-native-projection",
      subscriptionVersion: 1,
      eventTypes: ["catalog.catalog-item.published"],
      projectionHandlerSetNames: ["inventory-native-projection"],
      nativeHost: true,
    };
    const nativeManifest = { eventSubscriptions: [declaration] };
    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest: nativeManifest,
      handlers: { "catalog.inventory-native-projection": () => ({}) },
    });
    expect(subscription).toMatchObject({
      projectionName: "inventory-native-projection",
      handlers: {},
      eventTypes: ["catalog.catalog-item.published"],
      nativeHost: true,
    });
    expect(() =>
      buildEventSubscriptionsFromManifest({
        contextName: "inventory",
        manifest: nativeManifest,
        handlers: {
          "catalog.inventory-native-projection": () => ({
            "catalog.catalog-item.published": vi.fn(async () => undefined),
          }),
        },
      }),
    ).toThrow("which only the native projection host applies");
    const { eventTypes, ...withoutEvents } = declaration;
    void eventTypes;
    expect(() =>
      buildEventSubscriptionsFromManifest({
        contextName: "inventory",
        manifest: { eventSubscriptions: [withoutEvents] },
        handlers: { "catalog.inventory-native-projection": () => ({}) },
      }),
    ).toThrow("without eventTypes");
    expect(() =>
      buildEventSubscriptionsFromManifest({
        contextName: "inventory",
        manifest: { eventSubscriptions: [{ ...declaration, nativeHost: "yes" as unknown as boolean }] },
        handlers: { "catalog.inventory-native-projection": () => ({}) },
      }),
    ).toThrow("invalid nativeHost");
    // An ordinary subscription stays as it was.
    const [ordinary] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest: { eventSubscriptions: [{ ...declaration, nativeHost: false }] },
      handlers: { "catalog.inventory-native-projection": () => ({}) },
    });
    expect(ordinary).not.toHaveProperty("nativeHost");
  });

  it("uses one canonical missing declaration error", () => {
    expect(() =>
      buildEventSubscriptionsFromManifest({
        contextName: "inventory",
        manifest,
        handlers: {
          "catalog.inventory-missing-projection": () => ({}),
        },
      }),
    ).toThrow(
      "Context 'inventory' is missing an eventSubscriptions declaration for 'catalog' -> 'inventory-missing-projection'.",
    );
  });

  it("uses a declaration-borne subscription name and filters shared handlers to declared event types", () => {
    const sharedHandlers: ProjectorHandlerMap = {
      "catalog.catalog-item.published": async () => undefined,
      "catalog.catalog-item.retired": async () => undefined,
    };
    const buildHandlers = vi.fn(() => sharedHandlers);

    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest: {
        eventSubscriptions: [
          {
            ...manifest.eventSubscriptions![0],
            subscriptionName: "inventory.catalog-publication-projection",
            filterToEventTypes: true,
          },
        ],
      },
      handlers: {
        "catalog.inventory-catalog-item-projection": buildHandlers,
      },
    });

    expect(buildHandlers).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionName: "inventory.catalog-publication-projection",
        filterToEventTypes: true,
      }),
    );
    expect(subscription?.subscriptionName).toBe("inventory.catalog-publication-projection");
    expect(Object.keys(subscription?.handlers ?? {})).toEqual(["catalog.catalog-item.published"]);
  });

  it("keeps derived naming and unfiltered handlers when declaration options are absent", () => {
    const sharedHandlers: ProjectorHandlerMap = {
      "catalog.catalog-item.published": async () => undefined,
      "catalog.catalog-item.retired": async () => undefined,
    };

    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => sharedHandlers,
      },
    });

    expect(subscription?.subscriptionName).toBe("inventory.catalog-item-projection");
    expect(subscription?.handlers).toBe(sharedHandlers);
    expect(Object.keys(subscription?.handlers ?? {})).toEqual([
      "catalog.catalog-item.published",
      "catalog.catalog-item.retired",
    ]);
  });

  it("normalizes JSON-imported source context mount gating", () => {
    const sourceContextMount = "when-all-sources-mounted" as string;
    const handler = vi.fn(async () => undefined);
    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest: {
        eventSubscriptions: [
          {
            sourceContextName: "catalog",
            sourceContextMount,
            projectionName: "inventory-catalog-item-projection",
            subscriptionVersion: 2,
            projectionHandlerSetNames: ["inventory-catalog-item-projection"],
            eventTypes: ["catalog.catalog-item.published"],
          },
        ],
      },
      handlers: {
        "catalog.inventory-catalog-item-projection": () => ({
          "catalog.catalog-item.published": handler,
        }),
      },
    });

    expect(subscription).toMatchObject({
      sourceContextName: "catalog",
      sourceContextMount: "when-all-sources-mounted",
      projectionName: "inventory-catalog-item-projection",
    });
  });

  it("rejects unsupported JSON-imported source context mount gating", () => {
    expect(() =>
      buildEventSubscriptionsFromManifest({
        contextName: "inventory",
        manifest: {
          eventSubscriptions: [
            {
              sourceContextName: "catalog",
              sourceContextMount: "after-first-source" as string,
              projectionName: "inventory-catalog-item-projection",
              subscriptionVersion: 2,
              projectionHandlerSetNames: ["inventory-catalog-item-projection"],
            },
          ],
        },
        handlers: {
          "catalog.inventory-catalog-item-projection": () => ({}),
        },
      }),
    ).toThrow(
      "Context 'inventory' projection 'inventory-catalog-item-projection' declares unsupported sourceContextMount 'after-first-source'.",
    );
  });

  it("accepts payload-specific handler maps for future typed subscription declarations", () => {
    type CatalogPublishedPayload = Readonly<{
      itemId: string;
    }>;

    const handler: BcEventSubscriptionHandler<CatalogPublishedPayload> = async (event) => {
      expect(event.data.itemId).toBe("cat_1");
    };

    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => ({
          "catalog.catalog-item.published": handler,
        }),
      },
    });

    expect(subscription?.handlers["catalog.catalog-item.published"]).toBe(handler);
  });

  it("contextually types payloads in typed handler maps", () => {
    type CatalogEventPayloads = Readonly<{
      "catalog.catalog-item.published": Readonly<{
        itemId: string;
      }>;
    }>;

    const handlers = defineEventSubscriptionHandlers<CatalogEventPayloads>({
      "catalog.catalog-item.published": async (event) => {
        expect(event.data.itemId).toBe("cat_1");
        // @ts-expect-error typed subscription payloads reject fields not published by the event contract.
        expect(event.data.itemName).toBeUndefined();
      },
    });

    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => handlers,
      },
    });

    expect(subscription?.handlers["catalog.catalog-item.published"]).toBe(handlers["catalog.catalog-item.published"]);
  });
});

describe("buildEventReactionsFromManifest", () => {
  it("registers reaction-kind subscriptions from the declaration identity, events and order", () => {
    const handler = vi.fn(async () => undefined);
    const reactions = buildEventReactionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "ordering.inventory-order-reservation-workflow": () =>
          defineEventReactionHandlers({
            "ordering.order.created": handler,
          }),
      },
    });

    expect(reactions).toEqual([
      {
        subscriptionName: "inventory.order-reservation-workflow",
        handlerKind: "reaction",
        sourceContextName: "ordering",
        sourceContextMount: "when-mounted",
        projectionName: "inventory-order-reservation-workflow",
        reactionName: "inventory-order-reservation-workflow",
        subscriptionVersion: 1,
        handlers: {
          "ordering.order.created": handler,
        },
        eventTypes: ["ordering.order.created"],
        streamPrefixes: undefined,
        errorPolicy: undefined,
        order: 20,
      },
    ]);
  });

  it("builds reaction subscriptions without the retired per-reaction policy properties", () => {
    const [declared] = manifest.eventReactions ?? [];
    if (!declared) throw new Error("the fixture manifest declares one reaction");
    const staleDeclaration = { ...declared, idempotencyPolicy: "stale", retryPolicy: "stale", failurePolicy: "stale" };
    const buildReaction = (declaration: BcEventReactionDeclaration) =>
      buildEventReactionsFromManifest({
        contextName: "inventory",
        manifest: { eventReactions: [declaration] },
        handlers: {
          "ordering.inventory-order-reservation-workflow": () => ({}),
        },
      })[0];

    for (const reaction of [buildReaction(declared), buildReaction(staleDeclaration)]) {
      expect(reaction).toMatchObject({ handlerKind: "reaction", subscriptionVersion: 1, order: 20 });
      for (const retiredKey of ["idempotencyPolicy", "retryPolicy", "failurePolicy"]) {
        expect(reaction, retiredKey).not.toHaveProperty(retiredKey);
      }
    }
  });

  it("uses one canonical missing reaction declaration error", () => {
    expect(() =>
      buildEventReactionsFromManifest({
        contextName: "inventory",
        manifest,
        handlers: {
          "ordering.inventory-missing-reaction": () => ({}),
        },
      }),
    ).toThrow(
      "Context 'inventory' is missing an eventReactions declaration for 'ordering' -> 'inventory-missing-reaction'.",
    );
  });

  it("uses declaration-borne reaction naming and event-type filtering", () => {
    const createdHandler = vi.fn(async () => undefined);
    const cancelledHandler = vi.fn(async () => undefined);
    const buildHandlers = vi.fn(() =>
      defineEventReactionHandlers({
        "ordering.order.created": createdHandler,
        "ordering.order.cancelled": cancelledHandler,
      }),
    );
    const [reaction] = buildEventReactionsFromManifest({
      contextName: "inventory",
      manifest: {
        eventReactions: [
          {
            ...manifest.eventReactions![0],
            subscriptionName: "inventory.reservation-effects",
            filterToEventTypes: true,
          },
        ],
      },
      handlers: {
        "ordering.inventory-order-reservation-workflow": buildHandlers,
      },
    });

    expect(buildHandlers).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionName: "inventory.reservation-effects",
        filterToEventTypes: true,
      }),
    );
    expect(reaction?.subscriptionName).toBe("inventory.reservation-effects");
    expect(reaction?.handlers).toEqual({
      "ordering.order.created": createdHandler,
    });
  });

  it("keeps derived reaction naming and unfiltered handlers when declaration options are absent", () => {
    const sharedHandlers = defineEventReactionHandlers({
      "ordering.order.created": vi.fn(async () => undefined),
      "ordering.order.cancelled": vi.fn(async () => undefined),
    });
    const [reaction] = buildEventReactionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "ordering.inventory-order-reservation-workflow": () => sharedHandlers,
      },
    });

    expect(reaction?.subscriptionName).toBe("inventory.order-reservation-workflow");
    expect(reaction?.handlers).toBe(sharedHandlers);
    expect(Object.keys(reaction?.handlers ?? {})).toEqual(["ordering.order.created", "ordering.order.cancelled"]);
  });
});

describe("event handler registration types", () => {
  it("rejects declaration options on subscription and reaction handler registrations", () => {
    const subscriptionRegistrations: BcEventSubscriptionHandlerRegistrations = {
      "catalog.inventory-catalog-item-projection": {
        // @ts-expect-error subscriptionName is manifest declaration metadata, not handler registration metadata.
        subscriptionName: "inventory.catalog-item-projection",
        buildHandlers: () => ({}),
      },
    };
    const reactionRegistrations: BcEventReactionHandlerRegistrations = {
      "ordering.inventory-order-reservation-workflow": {
        // @ts-expect-error filterToEventTypes is manifest declaration metadata, not handler registration metadata.
        filterToEventTypes: true,
        buildHandlers: () => ({}),
      },
    };

    expect(subscriptionRegistrations).toBeDefined();
    expect(reactionRegistrations).toBeDefined();
  });
});

describe("defineBoundedContextModule", () => {
  it("normalizes all three account capability kinds from untrusted manifest JSON", () => {
    const accountCapabilities: readonly unknown[] = [
      {
        key: "authenticity.seller-included",
        description: "Seller-included authenticity evidence",
        kind: "boolean",
        defaultValue: false,
      },
      {
        key: "inventory.locations",
        description: "Inventory location limit",
        kind: "limit",
        defaultValue: 0,
      },
      {
        key: "mcp.rate-tier",
        description: "MCP rate tier",
        kind: "tier",
        allowedValues: ["standard", "priority"],
        defaultValue: "standard",
      },
    ];

    expect(
      normalizeContextManifest({
        contextName: "identity",
        apiBasePath: "/api/identity",
        streamPrefix: "identity.",
        accountCapabilities,
      }).accountCapabilities,
    ).toEqual(accountCapabilities);
  });

  it("rejects kind/default mismatches during manifest normalization", () => {
    const invalidDeclarations: readonly unknown[] = [
      {
        key: "account.boolean-test",
        description: "Boolean test",
        kind: "boolean",
        defaultValue: 1,
      },
      {
        key: "account.limit-test",
        description: "Limit test",
        kind: "limit",
        defaultValue: false,
      },
      {
        key: "account.tier-test",
        description: "Tier test",
        kind: "tier",
        allowedValues: ["standard"],
        defaultValue: false,
      },
    ];

    for (const declaration of invalidDeclarations) {
      expect(() =>
        normalizeContextManifest({
          contextName: "identity",
          apiBasePath: "/api/identity",
          streamPrefix: "identity.",
          accountCapabilities: [declaration],
        }),
      ).toThrow(/defaultValue/);
    }
  });

  it("rejects invalid account capability keys and kinds during manifest normalization", () => {
    for (const key of ["Rate Tier", "mcp.", ".rate-tier", "mcp..rate-tier", "mcp.rate_tier"]) {
      expect(() =>
        normalizeContextManifest({
          contextName: "platform-operations",
          apiBasePath: "/api/platform",
          streamPrefix: "platform-operations.",
          accountCapabilities: [
            {
              key,
              description: "Invalid key",
              kind: "boolean",
              defaultValue: false,
            },
          ],
        }),
      ).toThrow(new RegExp(`platform-operations.*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*invalid key`));
    }

    expect(() =>
      normalizeContextManifest({
        contextName: "platform-operations",
        apiBasePath: "/api/platform",
        streamPrefix: "platform-operations.",
        accountCapabilities: [
          {
            key: "mcp.rate-tier",
            description: "Invalid kind",
            kind: "meter",
            defaultValue: 0,
          },
        ],
      }),
    ).toThrow(/mcp\.rate-tier.*unsupported kind 'meter'/);
  });

  it("preserves absence while forwarding normalized declarations", () => {
    const absentManifest = normalizeContextManifest({
      contextName: "inventory",
      apiBasePath: "/api/inventory",
      streamPrefix: "inventory.",
    });
    const accountCapabilities: readonly unknown[] = [
      {
        key: "inventory.locations",
        description: "Inventory location limit",
        kind: "limit",
        defaultValue: 0,
      },
    ];
    const module = defineBoundedContextModule({
      manifest: {
        contextName: "inventory",
        apiBasePath: "/api/inventory",
        streamPrefix: "inventory.",
        accountCapabilities,
      },
      schemaSql: "",
      createServices: () => ({}),
      buildApis: () => [],
    });

    expect(absentManifest).not.toHaveProperty("accountCapabilities");
    expect(module.accountCapabilities).toEqual(accountCapabilities);
  });

  it("normalizes JSON-imported projection group gates and runtime profiles", () => {
    const sourceContextMount = "when-all-sources-mounted" as string;
    const resetStrategy = "append-only-no-reset" as string;
    const apiRuntimeProfile = "landing" as string;
    const workerRuntimeProfile = "public" as string;

    const normalizedManifest = defineBoundedContextManifest({
      contextName: "inventory",
      apiBasePath: "/api/inventory",
      streamPrefix: "inventory.",
      projectionGroups: [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog", "marketplace"],
          sourceContextMount,
          ownedTables: ["inventory_catalog_items"],
          resetStrategy,
        },
      ],
      apiRuntimeProfiles: [apiRuntimeProfile],
      workerRuntimeProfiles: [workerRuntimeProfile],
    });

    expect(normalizedManifest.projectionGroups).toEqual([
      {
        projectionName: "inventory-catalog-item-projection",
        sourceContextNames: ["catalog", "marketplace"],
        sourceContextMount: "when-all-sources-mounted",
        ownedTables: ["inventory_catalog_items"],
        resetStrategy: "append-only-no-reset",
      },
    ]);
    expect(normalizedManifest.apiRuntimeProfiles).toEqual(["landing"]);
    expect(normalizedManifest.workerRuntimeProfiles).toEqual(["public"]);
  });

  it("keeps Agent Coverage declarations as declared and preserves their absence", () => {
    const agentCoverage = {
      "offer-economics": { tools: ["platform-operations.get-offer-economics-summary"] },
      "sign-in": { exempt: "sign-in-flow", note: "Interactive sign-in.", tools: [] },
      "support-requests": { pending: "#9238" },
    } as const;

    const declared = defineBoundedContextManifest({
      contextName: "platform-operations",
      apiBasePath: "/api/platform-operations",
      streamPrefix: "platform-operations.",
      agentCoverage,
    });
    const absent = normalizeContextManifest({
      contextName: "platform-operations",
      apiBasePath: "/api/platform-operations",
      streamPrefix: "platform-operations.",
    });

    expect(declared.agentCoverage).toEqual(agentCoverage);
    expect(absent).not.toHaveProperty("agentCoverage");
  });

  it("derives manifest-owned module fields and keeps supplied wiring", async () => {
    const services = { db: "db" };
    const module = defineBoundedContextModule({
      manifest,
      schemaSql: "select 1;",
      schemaMigrations: [
        {
          migrationId: "20260703_example_index",
          description: "Create example index concurrently.",
          statements: ["CREATE INDEX CONCURRENTLY IF NOT EXISTS example_pages_id_idx ON example_pages (id);"],
        },
      ],
      createServices: () => services,
      buildApis: (createdServices) => [
        {
          mountPath: "/api/inventory",
          contextMountOrdinal: 1,
          router: `api:${createdServices.db}`,
        },
      ],
      buildMcpHandlers: () => ({
        toolHandlers: {
          "inventory.list-import-sources": () => ({ items: [], total: 0 }),
        },
      }),
      projectionHandlerSets: () => [],
      seedProfiles: ["scenario-seed"],
      seed: async () => undefined,
      reconcileBootstrapState: async () => undefined,
    });

    expect(module).toMatchObject({
      contextName: "inventory",
      routePrefix: "/api/inventory",
      streamPrefix: "inventory.",
      schemaSql: "select 1;",
      schemaMigrations: [
        expect.objectContaining({
          migrationId: "20260703_example_index",
          statements: ["CREATE INDEX CONCURRENTLY IF NOT EXISTS example_pages_id_idx ON example_pages (id);"],
        }),
      ],
      apiMounts: manifest.apiMounts,
      anonymousRoutes: manifest.anonymousRoutes,
      mcpCapabilities: manifest.mcpCapabilities,
      eventSubscriptions: manifest.eventSubscriptions,
      eventReactions: manifest.eventReactions,
      projectionGroups: manifest.projectionGroups,
      seedProfiles: ["scenario-seed"],
    });
    expect(module.createServices({}, undefined)).toBe(services);
    expect(module.buildApis(services)).toEqual([
      { mountPath: "/api/inventory", contextMountOrdinal: 1, router: "api:db" },
    ]);
    expect(module.buildMcpHandlers?.(services).toolHandlers?.["inventory.list-import-sources"]).toEqual(
      expect.any(Function),
    );
    await expect(module.seed?.({}, services, { enabledDataProfiles: ["scenario-seed"] })).resolves.toBeUndefined();
    await expect(
      module.reconcileBootstrapState?.({}, services, { enabledDataProfiles: ["critical-bootstrap"] }),
    ).resolves.toBeUndefined();
  });

  it("forwards normalized event subscription and reaction declarations", () => {
    const sourceContextMount = "when-all-sources-mounted" as string;
    const module = defineBoundedContextModule({
      manifest: {
        contextName: "inventory",
        apiBasePath: "/api/inventory",
        streamPrefix: "inventory.",
        eventSubscriptions: [
          {
            sourceContextName: "catalog",
            sourceContextMount,
            projectionName: "inventory-catalog-item-projection",
            subscriptionVersion: 2,
            projectionHandlerSetNames: ["inventory-catalog-item-projection"],
          },
        ],
        eventReactions: [
          {
            sourceContextName: "ordering",
            sourceContextMount,
            reactionName: "inventory-order-reservation-workflow",
            subscriptionVersion: 1,
            reactionHandlerSetNames: ["inventory-order-reservation-workflow"],
          },
        ],
      },
      schemaSql: "",
      createServices: () => ({}),
      buildApis: () => NO_API_ENTRIES,
    });

    expect(module.eventSubscriptions).toEqual([
      expect.objectContaining({
        sourceContextName: "catalog",
        sourceContextMount: "when-all-sources-mounted",
        projectionName: "inventory-catalog-item-projection",
      }),
    ]);
    expect(module.eventReactions).toEqual([
      expect.objectContaining({
        sourceContextName: "ordering",
        sourceContextMount: "when-all-sources-mounted",
        reactionName: "inventory-order-reservation-workflow",
      }),
    ]);
  });

  it("omits event declaration surfaces when the manifest omits them", () => {
    const module = defineBoundedContextModule({
      manifest: {
        contextName: "inventory",
        apiBasePath: "/api/inventory",
        streamPrefix: "inventory.",
      },
      schemaSql: "",
      createServices: () => ({}),
      buildApis: () => NO_API_ENTRIES,
    });

    expect(module).not.toHaveProperty("eventSubscriptions");
    expect(module).not.toHaveProperty("eventReactions");
  });
});
