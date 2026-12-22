import { afterEach, describe, expect, it, vi } from "vitest";

// Registration only: nothing here sends a request. Issue: https://github.com/chase-sets/chase-sets/issues/12625
type Ports = Parameters<(typeof import("../src/executors"))["connectorExecutors"]>[0];
const ports = { retentionStore: {}, clock: { now: () => 0 }, messageAccess: async () => false } as unknown as Ports;

describe("staged-import executor registration", () => {
  afterEach(() => {
    vi.doUnmock("@chase-sets/channels/client");
    vi.resetModules();
  });

  it("registers one staged import on the qualified host, built from the recorded qualification alone", async () => {
    const { connectorExecutors } = await import("../src/executors");
    const staged = connectorExecutors(ports).filter((executor) => executor.providerRequests !== undefined);
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({
      key: "tcgplayer-staged-import",
      unit: "reservation",
      providerRequests: "tcgplayer-staged-import",
      providerOrigin: "https://store.tcgplayer.com",
      // The longer dispatch exists only for a batch that is also moved to Live.
      dispatchDeadlineMs: 900_000,
      accepts: [
        ["publish", "draft"],
        ["update", "draft"],
        ["delist", "delist"],
      ],
      stagedBasis: {
        url: "https://store.tcgplayer.com/Admin/Pricing/DownloadStagedInventoryExportCSV",
        identityUrl: "https://sp-api.tcgplayer.com/account/auth-detail?api-version=1.0",
      },
    });
  });

  it.each(["createTcgplayerStagedImportExecutor", "createRecordedTcgplayerMoveToLiveStage"])(
    "registers no listing changes, and keeps the rest, when %s refuses its record",
    async (factory) => {
      vi.resetModules();
      vi.doMock("@chase-sets/channels/client", async (original) => ({
        ...(await original<object>()),
        [factory]: () => {
          throw new Error("invalid-record");
        },
      }));
      const { connectorExecutors } = await import("../src/executors");
      const executors = connectorExecutors(ports);
      expect(executors.filter((executor) => executor.providerRequests !== undefined)).toEqual([]);
      expect(executors.length).toBeGreaterThan(1);
    },
  );
});
