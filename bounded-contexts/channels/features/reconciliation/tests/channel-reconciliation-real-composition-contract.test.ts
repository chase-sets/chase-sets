import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../../../../..");
const source = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8");

describe("channel-reconciliation-real-composition-contract", () => {
  it("claimed-reconcile-production-day-after installs the owned persisted reader in every real service caller", () => {
    const index = source("bounded-contexts/channels/index.ts");
    const reader = source("bounded-contexts/channels/features/reconciliation/read-model/claimed.ts");
    expect(index).toContain("readClaimedChannelState: (input) => readPersistedClaimedState(pool, input)");
    expect(reader).toContain("readAppliedListingMembership(db");
    expect(reader).toContain("readSnapshotRowsById(db");
    expect(source("bounded-contexts/channels/support/runtime-support/worker-jobs.ts")).toContain(
      "services: ChannelsServices",
    );
    expect(source("deployables/platform-api/src/app.ts")).toContain("channelSaleRecorder");
  });
  it("mounts the real drift routes and requires every detail service at composition", () => {
    const api = source("bounded-contexts/channels/api.ts");
    const runtime = source("bounded-contexts/channels/features/reconciliation/api/runtime.ts");
    const guard = source("bounded-contexts/channels/support/runtime-support/services.ts");
    const adapter = source(
      "bounded-contexts/channels/features/connections/ui/account-channels-connection-route-adapter.tsx",
    );
    expect(api).toContain('app.route("/connections", createChannelDriftRoutes(services.reconciliation))');
    expect(runtime).toContain("readChannelDriftDetail(dependencies.db, input)");
    for (const method of [
      "readChannelDriftDetail",
      "readChannelDriftDecision",
      "acceptChannelDrift",
      "repushChannelListing",
    ])
      expect(guard).toContain(`Reflect.get(reconciliation, "${method}")`);
    expect(adapter).toContain("<ChannelDriftPanel");
    expect(adapter).toContain("loadIdentity: crypto.randomUUID()");
  });
  it("binds the imported Inventory recorder and real Channels service without a decoupled cast", () => {
    const contracts = source("bounded-contexts/channels/features/reconciliation/domain/contracts.ts");
    const inventory = source("bounded-contexts/inventory/support/runtime-support/services.ts");
    const worker = source("deployables/platform-worker/src/main.ts");
    const saleRecorderOwner = source(
      "bounded-contexts/channels/support/runtime-support/reconciliation-sale-recorder.ts",
    );
    expect(contracts).toContain('import type { RecordExternalChannelSale } from "@chase-sets/inventory/server"');
    expect(inventory).toContain("createInventoryExternalChannelSaleRuntime(deps, holdCollisions).bind(context)");
    expect(worker).toContain("createChannelsWorkerExternalChannelSaleRecorder(pools.inventory, pools.marketplace)");
    expect(saleRecorderOwner).toContain("createInventoryExternalChannelSaleRecorderForPool");
    expect(saleRecorderOwner).toContain("accountScopedWorkerContext(command.accountId)");
    expect(source("bounded-contexts/channels/support/runtime-support/worker-jobs.ts")).toContain(
      "services: ChannelsServices",
    );
    expect(worker).not.toMatch(/runtime\.services\.inventory\s+as\s+\{/);
    expect(worker).not.toMatch(/channelSaleRecorder[\s\S]{0,120}\bthrow\b/);
  });

  it("keeps API sale attribution in Channels rather than the API host", () => {
    const server = source("bounded-contexts/channels/server.ts");
    const host = source("deployables/platform-api/src/app.ts");
    expect(
      server.includes(
        'export { createChannelsApiExternalChannelSaleRecorder } from "./features/reconciliation/api/sale-recorder"',
      ),
      "Channels server must export the API sale recorder",
    ).toBe(true);
    expect(host.includes("createChannelsApiExternalChannelSaleRecorder("), "the API host must use the export").toBe(
      true,
    );
    expect(host.match(/\b(?:tnt_channels_api|usr_channels_api|createPlatformApiChannelSaleRecorder)\b/g)).toBeNull();
  });

  it("keeps the queue-owned hold interface required and checks both actual admission paths", () => {
    const contracts = source("bounded-contexts/channels/features/outbound-sync/domain/contracts.ts");
    const inline = source("bounded-contexts/channels/features/outbound-sync/api/runtime.ts");
    const claimed = source("bounded-contexts/channels/features/outbound-sync/api/store.ts");
    expect(contracts).toContain("readAdditionalOutboundHold:");
    expect(contracts).not.toContain("readAdditionalOutboundHold?:");
    expect(inline).toContain("await dependencies.readAdditionalOutboundHold");
    expect(claimed).toContain("await dependencies.readAdditionalOutboundHold");
  });

  it("keeps claimed publication memberless while inline carries exactly the two reconciliation reads", () => {
    const contracts = source("bounded-contexts/channels/features/publication-port/domain/contracts.ts");
    expect(contracts).toContain('| { execution: "claimed" }');
    expect(contracts).toContain("fetchChannelState(");
    expect(contracts).toContain("fetchSales(");
    expect(contracts).not.toMatch(/execution:\s*"claimed"[\s\S]{0,120}fetchChannelState/);
  });
});
