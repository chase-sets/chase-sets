import { expect, it } from "vitest";
import { resolveModuleProjectionGroups, resolveModuleSubscriptions } from "@chase-sets/bounded-context-runtime";
import { createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import { module as catalogModule } from "@chase-sets/catalog";
import { createInventoryServices } from "../support/runtime-support/services";
import { module as inventoryModule } from "..";

it("resolves inventory projection groups without Marketplace mounted", () => {
  const pool = {} as never;
  const catalogServices = catalogModule.createServices(createProjectionAwarePool(pool), {});
  const services = createInventoryServices(pool);
  const orderingSourceModule = {
    contextName: "ordering",
    routePrefix: "/api/marketplace",
    streamPrefix: "ordering.",
    schemaSql: "",
    apiMounts: [],
    createServices: () => ({}),
    buildApis: () => [],
  };
  const mountedContexts = [
    {
      contextName: "catalog",
      module: catalogModule,
      services: catalogServices,
      pool,
      projectionHandlerSets: catalogModule.projectionHandlerSets?.(catalogServices) ?? [],
    },
    {
      contextName: "ordering",
      mountRole: "source-only",
      module: orderingSourceModule,
      services: {},
      pool,
      projectionHandlerSets: [],
    },
    {
      contextName: "inventory",
      module: inventoryModule,
      services,
      pool,
      projectionHandlerSets: inventoryModule.projectionHandlerSets?.(services) ?? [],
    },
  ] as never;
  const runners = resolveModuleSubscriptions(mountedContexts);
  const groups = resolveModuleProjectionGroups(mountedContexts, runners);
  expect(groups.map((g: { projectionName: string }) => g.projectionName)).not.toContain(
    "inventory-turnaround-publication-projection",
  );
});
