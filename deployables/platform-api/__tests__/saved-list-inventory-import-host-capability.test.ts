import type { SavedListInventoryImportBatchCreator } from "@chase-sets/collections/server";
import type { InventoryServices } from "@chase-sets/inventory/server";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

const composition = vi.hoisted(() => ({ beforeRuntime: vi.fn<(port: unknown) => void>() }));

vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (registry, hostName, options) => {
      composition.beforeRuntime(options.hostPorts?.inventorySavedListImportBatchCreator);
      return actual.createApiHost(registry, hostName, options);
    },
  } satisfies typeof actual;
});

type ImportParams = Parameters<SavedListInventoryImportBatchCreator>[0];
type ImportContext = Parameters<SavedListInventoryImportBatchCreator>[1];

const params: ImportParams = {
  requestId: "synthetic-saved-list-import",
  accountId: "acc_fixture" as ImportParams["accountId"],
  source: { sourceKind: "saved-list", listId: "sl_fixture", listVersion: 1, lines: [] },
};
const context: ImportContext = {
  tenantId: "tnt_fixture" as ImportContext["tenantId"],
  audit: {
    performedByUserId: "usr_fixture" as ImportContext["audit"]["performedByUserId"],
    forAccountId: params.accountId,
  },
};
const unavailable = new Error("Inventory Saved List import service is unavailable.");

function compose(runtimeProfile: "public" | "landing", onPort?: (port: SavedListInventoryImportBatchCreator) => void) {
  const unexpectedDbCall = vi.fn(async (): Promise<never> => {
    throw new Error("Unexpected Saved List Inventory import database call.");
  });
  const pools = Object.fromEntries(
    getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
      name,
      { query: unexpectedDbCall, connect: unexpectedDbCall },
    ]),
  );
  let port: SavedListInventoryImportBatchCreator | undefined;
  composition.beforeRuntime.mockImplementationOnce((candidate) => {
    if (typeof candidate !== "function") throw new Error("The Collections Inventory import port was not supplied.");
    port = candidate as SavedListInventoryImportBatchCreator;
    onPort?.(port);
  });
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  if (!port) throw new Error("The real host composition was not called.");
  return { runtime, port, unexpectedDbCall };
}

describe("Saved List Inventory import host capability", () => {
  it("rejects before runtime assignment and delegates after Inventory mounts", async () => {
    const beforeMountAssertions: Promise<unknown>[] = [];
    const beforeMount = vi.fn((port: SavedListInventoryImportBatchCreator) => {
      beforeMountAssertions.push(expect(port(params, context)).rejects.toThrow(unavailable));
    });
    const { runtime, port, unexpectedDbCall } = compose("public", beforeMount);
    expect(beforeMount).toHaveBeenCalledExactlyOnceWith(port);
    await Promise.all(beforeMountAssertions);
    expect(runtime.mountedContexts.map((entry) => entry.contextName)).toEqual(
      expect.arrayContaining(["inventory", "collections"]),
    );

    const inventory = runtime.services.inventory as InventoryServices;
    const result = { batchId: "imb_fixture", jobId: "job_fixture", reviewHref: "/inventory/imports/imb_fixture" };
    const createBatch = vi.spyOn(inventory.importBatches, "createSavedListImportBatch").mockResolvedValueOnce(result);
    await expect(port(params, context)).resolves.toBe(result);
    expect(createBatch).toHaveBeenCalledOnce();
    expect(createBatch.mock.calls[0]?.[0]).toBe(params);
    expect(createBatch.mock.calls[0]?.[1]).toBe(context);

    const failure = new Error("Synthetic Inventory import failure.");
    createBatch.mockRejectedValueOnce(failure);
    await expect(port(params, context)).rejects.toBe(failure);
    expect(unexpectedDbCall).not.toHaveBeenCalled();
  });

  it("preserves the unavailable error in the unmounted landing profile", async () => {
    const { runtime, port, unexpectedDbCall } = compose("landing");
    expect(runtime.mountedContexts.map((entry) => entry.contextName)).not.toContain("inventory");
    expect(runtime.services.inventory).toBeUndefined();
    await expect(port(params, context)).rejects.toThrow(unavailable);
    expect(unexpectedDbCall).not.toHaveBeenCalled();
  });
});
