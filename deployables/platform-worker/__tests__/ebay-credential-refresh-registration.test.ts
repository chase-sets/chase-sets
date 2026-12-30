import { describe, expect, it, vi } from "vitest";
import { module as channelsModule } from "@chase-sets/channels";
const { createChannelsEbayListingLabelRunners } = channelsModule.workerJobFactories;
import { parseEbayOAuthConfiguration } from "@chase-sets/channels/server";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import { createRegisteredScheduledRunners } from "./scheduled-job-test-support";
import { livenessConfig } from "./channels-liveness-config";

describe("eBay credential refresh registered worker", () => {
  it("registers exactly once at the policy cadence and omitted-runner control does not invoke maintenance", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db");
    };
    const db = { query: unavailable, connect: unavailable };
    const channels = channelsModule.createServices(db, {
      channelSaleRecorder: unavailable,
      ebayOAuthConfiguration: parseEbayOAuthConfiguration(
        "sandbox",
        "synthetic-app",
        "synthetic-secret",
        "synthetic-runame",
      ),
    });
    const sweep = vi.spyOn(channels.ebayConnection!.credentialRefresh, "sweep").mockResolvedValue(1);
    const controlPlane = createPostgresPlatformControlPlane(db);
    const claim = vi.spyOn(controlPlane, "claimScheduledRunner").mockResolvedValueOnce(true).mockResolvedValue(false);
    vi.spyOn(controlPlane, "recordScheduledRunnerCompleted").mockResolvedValue(undefined);
    const runners = createRegisteredScheduledRunners({
      services: { channels },
      config: livenessConfig,
      controlPlane,
      logger: { info: vi.fn(), warn: vi.fn() },
      workSignalCleanup: () => ({ workSignalStore: createPostgresWorkSignalStore(db), intervalMs: 60000 }),
      retentionSweep: () => ({ targets: [] }),
    }).filter((r) => r.name === "channels.ebay-credential-refresh");
    expect(runners).toHaveLength(1);
    for (const runner of runners.filter(() => false)) await runner.runOnce();
    expect(sweep).not.toHaveBeenCalled();
    await runners[0].runOnce();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledWith(expect.objectContaining({ intervalMs: 450000 }));
    await runners[0].runOnce();
    expect(sweep).toHaveBeenCalledTimes(1);
  });
  it("follows custom labels in a lane of its own wherever eBay is configured, and nowhere else", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db");
    };
    const db = { query: unavailable, connect: unavailable };
    const lanes = (application: ReturnType<typeof parseEbayOAuthConfiguration>) => {
      const channels = channelsModule.createServices(db, {
        channelSaleRecorder: unavailable,
        ebayOAuthConfiguration: application,
      });
      const processed = vi.spyOn(channels.ebayListingLabels, "processListingLabels").mockResolvedValue(1);
      return { processed, runners: createChannelsEbayListingLabelRunners({ services: { channels } }) };
    };
    expect(lanes(null).runners).toEqual([]);
    const { processed, runners } = lanes(
      parseEbayOAuthConfiguration("sandbox", "synthetic-app", "synthetic-secret", "synthetic-runame"),
    );
    expect(runners.map(({ name }) => name)).toEqual(["job:channels.ebay-listing-labels.lane-1"]);
    await expect(runners[0]!.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(processed).toHaveBeenCalledOnce();
  });
  it("reads eBay listings for inventory in a lane of its own wherever eBay is configured, and nowhere else", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db");
    };
    const db = { query: unavailable, connect: unavailable };
    const lanes = (application: ReturnType<typeof parseEbayOAuthConfiguration>) => {
      const channels = channelsModule.createServices(db, {
        channelSaleRecorder: unavailable,
        ebayOAuthConfiguration: application,
      });
      const processed = vi.spyOn(channels.ebayListingStock, "processStockLists").mockResolvedValue(1);
      return {
        processed,
        runners: channelsModule.workerJobFactories.createChannelsEbayListingStockRunners({ services: { channels } }),
      };
    };
    expect(lanes(null).runners).toEqual([]);
    const { processed, runners } = lanes(
      parseEbayOAuthConfiguration("sandbox", "synthetic-app", "synthetic-secret", "synthetic-runame"),
    );
    expect(runners.map(({ name }) => name)).toEqual(["job:channels.ebay-listing-stock.lane-1"]);
    await expect(runners[0]!.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(processed).toHaveBeenCalledOnce();
  });
  it("brings eBay photos in a lane of its own wherever eBay is configured, and nowhere else", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db");
    };
    const db = { query: unavailable, connect: unavailable };
    const lanes = (application: ReturnType<typeof parseEbayOAuthConfiguration>) => {
      const channels = channelsModule.createServices(db, {
        channelSaleRecorder: unavailable,
        ebayOAuthConfiguration: application,
      });
      const processed = vi.spyOn(channels.ebayListingPhotos, "processListingPhotos").mockResolvedValue(1);
      return {
        processed,
        runners: channelsModule.workerJobFactories.createChannelsEbayListingPhotoRunners({ services: { channels } }),
      };
    };
    expect(lanes(null).runners).toEqual([]);
    const { processed, runners } = lanes(
      parseEbayOAuthConfiguration("sandbox", "synthetic-app", "synthetic-secret", "synthetic-runame"),
    );
    expect(runners.map(({ name }) => name)).toEqual(["job:channels.ebay-listing-photos.lane-1"]);
    await expect(runners[0]!.runOnce()).resolves.toMatchObject({ processed: 1 });
    expect(processed).toHaveBeenCalledOnce();
  });
  it("compares managed listings with eBay every minute, only where eBay is configured and the setting is on", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db");
    };
    const db = { query: unavailable, connect: unavailable };
    const application = parseEbayOAuthConfiguration("sandbox", "synthetic-app", "synthetic-secret", "synthetic-runame");
    const controlPlane = createPostgresPlatformControlPlane(db);
    const claim = vi.spyOn(controlPlane, "claimScheduledRunner").mockResolvedValue(true);
    vi.spyOn(controlPlane, "recordScheduledRunnerCompleted").mockResolvedValue(undefined);
    const registered = (ports: {
      ebayOAuthConfiguration: typeof application;
      ebayListingComparisonEnabled?: boolean;
    }) => {
      const channels = channelsModule.createServices(db, { channelSaleRecorder: unavailable, ...ports });
      const compare = vi.spyOn(channels.ebayOutsideChanges, "compareListings").mockResolvedValue(3);
      return {
        compare,
        runners: channelsModule.workerJobFactories.createChannelsEbayListingComparisonRunners({
          services: { channels },
          controlPlane,
        }),
      };
    };
    expect(registered({ ebayOAuthConfiguration: application }).runners).toEqual([]);
    expect(registered({ ebayOAuthConfiguration: null, ebayListingComparisonEnabled: true }).runners).toEqual([]);
    const { compare, runners } = registered({
      ebayOAuthConfiguration: application,
      ebayListingComparisonEnabled: true,
    });
    expect(runners.map(({ name }) => name)).toEqual(["channels.ebay-listing-comparison"]);
    await expect(runners[0]!.runOnce()).resolves.toMatchObject({ processed: 3 });
    expect(compare).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalledWith(expect.objectContaining({ intervalMs: 60_000 }));
  });
});
