import { describe, expect, it, vi } from "vitest";
import {
  defineBoundedContextModule,
  type BcApiEntry,
  type BcEventSubscription,
} from "@chase-sets/bounded-context-module";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { resolveModuleProjectionGroups } from "./projection-groups";
import { resolveModuleSubscriptions, type MountedContextRuntimeEntry } from "./subscriptions";

const NO_API_ENTRIES: readonly BcApiEntry[] = [];

describe("inline apply eligibility validation", () => {
  it.each([
    {
      name: "multi-source",
      sourceContextNames: ["checkout", "catalog"],
      handlerKind: "projection" as const,
      cascade: false,
      errorPolicy: undefined,
      sideEffectOnly: false,
      ownedTables: ["checkout_pages"],
      resetStrategy: "truncate-owned-tables" as const,
      expected: "single-source, same-context",
    },
    {
      name: "reaction",
      sourceContextNames: ["checkout"],
      handlerKind: "reaction" as const,
      cascade: false,
      errorPolicy: undefined,
      sideEffectOnly: false,
      ownedTables: ["checkout_pages"],
      resetStrategy: "truncate-owned-tables" as const,
      expected: "reaction handlers",
    },
    {
      name: "cascade",
      sourceContextNames: ["checkout"],
      handlerKind: "projection" as const,
      cascade: true,
      errorPolicy: undefined,
      sideEffectOnly: false,
      ownedTables: ["checkout_pages"],
      resetStrategy: "truncate-owned-tables" as const,
      expected: "cascade-capable projections",
    },
    {
      name: "global-strict",
      sourceContextNames: ["checkout"],
      handlerKind: "projection" as const,
      cascade: false,
      errorPolicy: "global-strict" as const,
      sideEffectOnly: false,
      ownedTables: ["checkout_pages"],
      resetStrategy: "truncate-owned-tables" as const,
      expected: "global-strict projections require total global order",
    },
    {
      name: "side-effect-only",
      sourceContextNames: ["checkout"],
      handlerKind: "projection" as const,
      cascade: false,
      errorPolicy: undefined,
      sideEffectOnly: true,
      ownedTables: [],
      resetStrategy: "replay-only" as const,
      expected: "side-effect-only handlers",
    },
  ])(
    "rejects $name projection declarations",
    ({
      sourceContextNames,
      handlerKind,
      cascade,
      errorPolicy,
      sideEffectOnly,
      ownedTables,
      resetStrategy,
      expected,
    }) => {
      const pool = { query: vi.fn() } as unknown as PgTransactionalPool;
      const set = createProjectionHandlerSet({
        projectionName: "checkout.pages",
        handlers: { "checkout.changed": async () => undefined },
        inlineApply: true,
      });
      const subscription: BcEventSubscription = {
        subscriptionName: "checkout.pages",
        handlerKind: "projection",
        sourceContextName: "checkout",
        projectionName: "checkout.pages",
        subscriptionVersion: 1,
        handlers: set.handlers,
        checkpointBatchSize: cascade ? 1 : 10,
        errorPolicy,
      };
      const module = defineBoundedContextModule({
        manifest: {
          contextName: "checkout",
          apiBasePath: "/api/checkout",
          streamPrefix: "checkout.",
          eventSubscriptions: [
            {
              sourceContextName: "checkout",
              projectionName: "checkout.pages",
              subscriptionVersion: 1,
              projectionHandlerSetNames: ["checkout.pages"],
            },
          ],
          projectionGroups: [
            {
              projectionName: "checkout.pages",
              handlerKind,
              sourceContextNames,
              ownedTables,
              sideEffectOnly,
              resetStrategy,
            },
          ],
        },
        schemaSql: "",
        createServices: () => ({}),
        buildApis: () => NO_API_ENTRIES,
        projectionHandlerSets: () => [set],
        buildSubscriptions: () => [subscription],
      });
      const mounted: MountedContextRuntimeEntry[] = [
        {
          contextName: "checkout",
          module,
          services: {},
          pool,
          projectionHandlerSets: [set],
        },
        ...(sourceContextNames.includes("catalog")
          ? [
              {
                contextName: "catalog",
                module: defineBoundedContextModule({
                  manifest: { contextName: "catalog", apiBasePath: "/api/catalog", streamPrefix: "catalog." },
                  schemaSql: "",
                  createServices: () => ({}),
                  buildApis: () => NO_API_ENTRIES,
                }),
                services: {},
                pool,
                projectionHandlerSets: [],
              } satisfies MountedContextRuntimeEntry,
            ]
          : []),
      ];
      const runners = resolveModuleSubscriptions(mounted);

      expect(() => resolveModuleProjectionGroups(mounted, runners)).toThrow(expected);
    },
  );
});
