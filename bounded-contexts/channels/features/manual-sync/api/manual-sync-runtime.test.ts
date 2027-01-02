import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ChannelConnectionServices } from "../../connections/domain/contracts";
import type { TcgplayerCsvServices } from "../../tcgplayer-csv/api/runtime";
import type { ChannelSyncRun, ChannelSyncRunMember } from "../../tcgplayer-csv/domain/contracts";
import { getPublicChannelConnection } from "../../connections/read-model/queries";
import { createManualSyncRuntime } from "./runtime";
import { liveAuthority } from "../domain/coverage-test-support";

const context: EventStoreContext = {
  tenantId: "tenant" as never,
  audit: { performedByUserId: "seller" as never, forAccountId: "account-owner" as never },
};

describe("manual-sync runtime binding", () => {
  it("manual-sync-coverage-composition: readPanel, compose and retryClamp read current authority without changing actions", async () => {
    const current = run();
    const tcgplayerCsv = producer(current);
    tcgplayerCsv.composeTcgplayerSyncRun = vi.fn(async () => ({
      run: current,
      composition: { members: current.members, batch: null },
    }));
    const readAuthority = vi.fn(async () => liveAuthority());
    const recover = vi.fn();
    const engage = vi.fn();
    const runtime = createManualSyncRuntime({
      db: statefulPanelDb(current.runId) as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      connectorFeed: { readAuthority },
      policies: fallbackPolicies(),
      marketplaceClamp: {
        kind: "available",
        port: {
          recover,
          engage,
        },
      },
    });
    const input = { accountId: "account-owner", connectionId: current.connectionId };
    const panels = [
      await runtime.readPanel(input),
      await runtime.compose(input, context),
      await runtime.retryClamp({ ...input, runId: current.runId, expectedRevision: current.revision }, context),
    ];
    for (const panel of panels)
      expect(panel).toMatchObject({ inboundCoverage: { state: "live", reason: null }, actions: ["download"] });
    expect(readAuthority).toHaveBeenCalledTimes(4);
    for (const call of readAuthority.mock.calls) expect(call).toEqual([input]);
    expect(engage).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    readAuthority.mockResolvedValue(darkAuthority());
    await expect(runtime.readPanel(input)).resolves.toMatchObject({
      inboundCoverage: { state: "dark", reason: "inbound-authority-revoked" },
      actions: ["download"],
    });
    readAuthority.mockRejectedValue(new Error("synthetic-secret-sentinel"));
    await expect(runtime.readPanel(input)).rejects.toMatchObject({ message: "manual-sync-unavailable" });
  });

  it("never reads authority for a foreign or missing connection", async () => {
    const readAuthority = vi.fn();
    const runtime = createManualSyncRuntime({
      db: db() as never,
      connections: connections(null),
      tcgplayerCsv: producer(),
      connectorFeed: { readAuthority },
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "not-mounted" },
    });
    for (const connectionId of ["missing", "foreign"]) {
      await expect(runtime.readPanel({ accountId: "account-owner", connectionId })).resolves.toBeNull();
    }
    expect(readAuthority).not.toHaveBeenCalled();
  });

  it("keeps the actual closed connection query rejecting a synthetic run field", async () => {
    await expect(
      getPublicChannelConnection(
        db() as never,
        {
          accountId: "account-owner",
          connectionId: "connection-tcg",
          runId: "synthetic-extra-field",
        } as never,
      ),
    ).rejects.toMatchObject({ code: "invalid-input" });
  });

  it.each([
    { name: "active TCGplayer connection", error: null },
    { name: "wrong account", accountId: "account-other", error: "connection-not-found" },
    { name: "missing connection", connectionId: "missing", error: "connection-not-found" },
    { name: "pending connection", status: "pending-setup", error: "manual-sync-unavailable" },
    { name: "paused connection", status: "paused", error: "manual-sync-unavailable" },
    { name: "disconnected connection", status: "disconnected", error: "manual-sync-unavailable" },
    { name: "non-TCGplayer connection", providerKey: "ebay", error: "manual-sync-unavailable" },
  ])("authorizes ingest through the actual closed query: $name", async (scenario) => {
    const connection = activeConnection();
    const database = {
      query: vi.fn(async (_sql: string, parameters?: readonly unknown[]) => ({
        rows:
          parameters?.[0] === "account-owner" && parameters[1] === connection.connectionId
            ? [
                {
                  account_id: "account-owner",
                  connection_id: connection.connectionId,
                  provider_key: scenario.providerKey ?? connection.providerKey,
                  environment: connection.environment,
                  status: scenario.status ?? connection.status,
                  created_at: connection.createdAt,
                  bindings: connection.storageLocationIds.map((storageLocationId) => ({
                    storageLocationId,
                    revision: 1,
                  })),
                },
              ]
            : [],
      })),
    };
    const channelConnections = connections(null);
    channelConnections.getConnection = vi.fn((input) => getPublicChannelConnection(database as never, input));
    const tcgplayerCsv = producer();
    const parsed = {
      kind: "parsed" as const,
      surface: "staged" as const,
      header: ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"],
      conditionColumn: "absent" as const,
      parsedRowCount: 1,
      completeness: "unverified" as const,
      rows: [
        {
          externalKey: "987650",
          conditionText: null,
          totalQuantity: 0,
          pendingQuantityDelta: 0,
          priceAmountText: "1.00",
          priceAmountMinor: 100,
          referenceColumns: {},
          rowNumber: 2,
        },
      ],
    };
    const snapshot = {
      snapshotId: "cis_runtime",
      snapshotGeneration: 3,
      connectionId: connection.connectionId,
      providerKey: "tcgplayer" as const,
      surface: "staged" as const,
      parsedRowCount: 1,
      completeness: "unverified" as const,
      ingestedAt: "2026-09-22T14:00:00.000Z",
      capturedAt: "2026-09-22T13:47:54.000Z",
      capturedAtSource: "operator-declared" as const,
    };
    tcgplayerCsv.ingestTcgplayerExportSnapshot = vi.fn(async () => ({ ...parsed, snapshot }));
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: database as never,
      connections: channelConnections,
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "not-mounted" },
      now: () => "2026-09-22T14:00:00.000Z",
    });
    const csv = `${parsed.header.join(",")}\n987650,0,0,1.00\n`;
    const input = {
      accountId: scenario.accountId ?? "account-owner",
      connectionId: scenario.connectionId ?? connection.connectionId,
      surface: "staged" as const,
      fileName: "staged.csv",
      bytes: new TextEncoder().encode(csv),
      capturedAt: "2026-09-22T13:47:54.000Z",
      capturedAtSource: "operator-declared" as const,
    };

    if (scenario.error) {
      await expect(runtime.ingest(input)).rejects.toMatchObject({ code: scenario.error });
      expect(tcgplayerCsv.ingestTcgplayerExportSnapshot).not.toHaveBeenCalled();
    } else {
      await expect(runtime.ingest(input)).resolves.toStrictEqual({
        surface: "staged",
        probe: expect.objectContaining({ fileName: "staged.csv", logicalRows: 1 }),
        outcome: { kind: "ingested", snapshotId: "cis_runtime", snapshotGeneration: 3, parsedRowCount: 1 },
      });
      expect(tcgplayerCsv.ingestTcgplayerExportSnapshot).toHaveBeenCalledExactlyOnceWith({
        snapshotId: expect.any(String),
        connectionId: input.connectionId,
        surface: input.surface,
        csv,
        limits: { maxRecords: 100_000 },
        ingestedAt: "2026-09-22T14:00:00.000Z",
        capturedAt: input.capturedAt,
        capturedAtSource: input.capturedAtSource,
      });
    }
    expect(channelConnections.getConnection).toHaveBeenCalledExactlyOnceWith({
      accountId: input.accountId,
      connectionId: input.connectionId,
    });
    expect(database.query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("WHERE account_id = $1 AND connection_id = $2"),
      [input.accountId, input.connectionId],
    );
  });

  it("refuses a missing connection before policy resolution or producer composition", async () => {
    const tcgplayerCsv = producer();
    const resolvePolicy = vi.fn();
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(null),
      tcgplayerCsv,
      policies: { resolvePolicy },
      marketplaceClamp: { kind: "not-mounted" },
    });
    await expect(
      runtime.compose({ accountId: "account-owner", connectionId: "missing" }, context),
    ).rejects.toMatchObject({
      code: "connection-not-found",
    });
    expect(resolvePolicy).not.toHaveBeenCalled();
    expect(tcgplayerCsv.composeTcgplayerSyncRun).not.toHaveBeenCalled();
  });

  it("resolves both policies once at one instant and passes the frozen lease tuple to the actual producer API", async () => {
    const tcgplayerCsv = producer();
    const resolvePolicy = vi.fn(
      async (definition: Readonly<{ policyKey: string }>, params: Readonly<{ at: string }>) => ({
        policyKey: definition.policyKey,
        value:
          definition.policyKey === "channels.tcgplayer-manual-claim-lease"
            ? { leaseMs: 60_000 }
            : { maxRowsPerBatch: 500 },
        source: "fallback" as const,
        documentId: null,
        effectiveFrom: null,
        effectiveUntil: null,
        resolvedAt: params.at,
      }),
    );
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: resolvePolicy as never },
      marketplaceClamp: { kind: "not-mounted" },
      now: () => "2026-09-10T12:00:00.000Z",
    });
    await expect(
      runtime.compose({ accountId: "account-owner", connectionId: "connection-tcg" }, context),
    ).rejects.toMatchObject({
      code: "invalid-action",
    });
    expect(resolvePolicy).toHaveBeenCalledTimes(2);
    expect(resolvePolicy.mock.calls.map((call) => call[1])).toEqual([
      { at: "2026-09-10T12:00:00.000Z" },
      { at: "2026-09-10T12:00:00.000Z" },
    ]);
    expect(tcgplayerCsv.composeTcgplayerSyncRun).toHaveBeenCalledWith(
      expect.objectContaining({
        leaseMs: 60_000,
        resolvedPolicy: { maxRowsPerBatch: 500 },
        manualClaimLeasePolicySnapshot: expect.objectContaining({
          source: "fallback",
          value: { leaseMs: 60_000 },
          digest: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
      context,
    );
    expect(resolvePolicy).toHaveBeenCalledBefore(tcgplayerCsv.composeTcgplayerSyncRun as never);
  });

  it("uses genuine unique run listingIds without a captured-cap read before claim", async () => {
    const composed = run();
    const tcgplayerCsv = producer(composed);
    const engage = vi.fn(async () => ({
      kind: "engaged" as const,
      requestedListingCount: 1,
      affectedListingCount: 2,
      clampedListingCount: 2,
      recoveryListingCount: 0,
    }));
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => darkAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "available", port: { engage, recover: vi.fn() } },
    });
    const result = await runtime.claimAndDownload(
      { accountId: "account-owner", connectionId: composed.connectionId, runId: composed.runId, expectedRevision: 1 },
      context,
    );
    expect(engage).toHaveBeenCalledWith(
      {
        accountId: "account-owner",
        connectionId: composed.connectionId,
        runId: composed.runId,
        listingIds: ["listing-1"],
      },
      context,
    );
    expect(result.batch.rows).toHaveLength(1);
    expect(tcgplayerCsv.claimRun).toHaveBeenCalledWith({ runId: composed.runId, expectedRevision: 1 }, context);
  });

  it.each([
    ["claimAndDownload", "composed"],
    ["retryClamp", "composed"],
    ["release", "claimed"],
    ["recordUploadAttempt", "claimed"],
    ["recordValidationCancellation", "claimed"],
    ["verify", "awaiting-verification"],
  ] as const)("passes only the closed connection input for the %s run action", async (operation, state) => {
    const current = { ...run(), state } as ChannelSyncRun;
    const channelConnections = connections(activeConnection());
    const tcgplayerCsv = producer(current);
    tcgplayerCsv.releaseRun = vi.fn(async () => ({ ...current, state: "composed" as const, revision: 2 }));
    tcgplayerCsv.recordUploadAttempt = vi.fn(async () => current);
    tcgplayerCsv.recordValidationCancellation = vi.fn(async () => current);
    tcgplayerCsv.verifyRun = vi.fn(async () => current);
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: channelConnections,
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: {
        kind: "available",
        port: {
          engage: vi.fn(async () => ({
            kind: "engaged" as const,
            requestedListingCount: 1,
            affectedListingCount: 1,
            clampedListingCount: 1,
            recoveryListingCount: 0,
          })),
          recover: vi.fn(async () => ({
            kind: "released" as const,
            examinedListingCount: 1,
            releasedListingCount: 1,
            retainedListingCount: 0,
            recoveryListingCount: 0,
            heldListingCount: 0,
          })),
        },
      },
    });
    const input = {
      accountId: "account-owner",
      connectionId: current.connectionId,
      runId: current.runId,
      expectedRevision: current.revision,
    };

    if (operation === "claimAndDownload") await runtime.claimAndDownload(input, context);
    if (operation === "retryClamp") await runtime.retryClamp(input, context);
    if (operation === "release") await runtime.release(input, context);
    if (operation === "recordUploadAttempt") {
      await runtime.recordUploadAttempt(
        { ...input, uploadAttemptedAt: "2026-09-10T12:10:00.000Z", fileName: "staged.csv" },
        context,
      );
    }
    if (operation === "recordValidationCancellation") await runtime.recordValidationCancellation(input, context);
    if (operation === "verify") {
      await runtime.verify(
        {
          ...input,
          verificationSnapshotId: "snapshot-newer-staged",
          importSummary: {
            fileName: "staged.csv",
            dateImportedText: "09/10/2026",
            numberOfProducts: 1,
            recordedAt: "2026-09-10T12:12:00.000Z",
          },
        },
        context,
      );
    }

    expect(channelConnections.getConnection).toHaveBeenCalledWith({
      accountId: "account-owner",
      connectionId: current.connectionId,
    });
  });

  it("refuses foreign and duplicate run membership before clamp or producer claim", async () => {
    const genuine = run();
    const duplicate = { ...genuine, members: [genuine.members[0]!, genuine.members[0]!] };
    const tcgplayerCsv = producer(duplicate);
    const engage = vi.fn();
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "available", port: { engage, recover: vi.fn() } },
    });
    await expect(
      runtime.claimAndDownload(
        { accountId: "account-owner", connectionId: genuine.connectionId, runId: genuine.runId, expectedRevision: 1 },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid-action" });
    expect(engage).not.toHaveBeenCalled();
    expect(tcgplayerCsv.claimRun).not.toHaveBeenCalled();

    tcgplayerCsv.readRun = vi.fn(async () => ({ ...genuine, connectionId: "connection-foreign" }));
    await expect(
      runtime.claimAndDownload(
        { accountId: "account-owner", connectionId: genuine.connectionId, runId: genuine.runId, expectedRevision: 1 },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid-action" });
    expect(engage).not.toHaveBeenCalled();
  });

  it("uses all 501 genuine run members after a later batch-cap revision lowers the producer cap to 500", async () => {
    const first = run();
    const template = first.members[0];
    if (!template || template.memberKind !== "composed") throw new Error("Expected a composed member fixture.");
    const members: ChannelSyncRunMember[] = Array.from({ length: 501 }, (_, index) => ({
      ...template,
      operationId: `operation-${index}`,
      attemptId: `attempt-${index}`,
      channelListingId: `channel-listing-${index}`,
      listingId: `listing-${index}`,
      externalKey: `product:${index}`,
      csvRow: {
        "TCGplayer Id": String(index),
        "Add to Quantity": "-1",
        "TCG Marketplace Price": "1.25",
      },
      ordinal: index,
    }));
    const composed: ChannelSyncRun = {
      ...first,
      membershipCompleteness: { kind: "complete" as const, total: members.length },
      members,
    };
    const tcgplayerCsv = producer(composed);
    const engage = vi.fn(async (_input: Readonly<{ listingIds: readonly string[] }>, _context: EventStoreContext) => ({
      kind: "engaged" as const,
      requestedListingCount: members.length,
      affectedListingCount: members.length,
      clampedListingCount: members.length,
      recoveryListingCount: 0,
    }));
    const resolvePolicy = vi.fn(async () => ({ value: { maxRowsPerBatch: 500 } }));
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => darkAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: resolvePolicy as never },
      marketplaceClamp: { kind: "available", port: { engage, recover: vi.fn() } },
    });

    await expect(
      runtime.claimAndDownload(
        { accountId: "account-owner", connectionId: composed.connectionId, runId: composed.runId, expectedRevision: 1 },
        context,
      ),
    ).resolves.toMatchObject({ batch: { rows: expect.any(Array) } });
    expect(engage.mock.calls[0]?.[0].listingIds).toHaveLength(501);
    expect(resolvePolicy).not.toHaveBeenCalled();
  });

  it("refuses UTF-8 and logical-record bounds before the imported producer writes", async () => {
    const tcgplayerCsv = producer();
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "not-mounted" },
    });
    const input = {
      accountId: "account-owner",
      connectionId: "connection-tcg",
      surface: "staged" as const,
      fileName: "staged.csv",
      capturedAt: "2026-09-10T12:00:00.000Z",
      capturedAtSource: "ingest" as const,
    };
    await expect(runtime.ingest({ ...input, bytes: Uint8Array.of(0xff) })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      runtime.ingest({ ...input, bytes: new TextEncoder().encode(`id\n${"1\n".repeat(100_001)}`) }),
    ).rejects.toMatchObject({ code: "export-record-limit-exceeded" });
    expect(tcgplayerCsv.ingestTcgplayerExportSnapshot).not.toHaveBeenCalled();
  });

  it("keeps recovery explicit until retry establishes complete ownership, then restores composed download", async () => {
    const composed = run();
    const tcgplayerCsv = producer(composed);
    const database = statefulPanelDb(composed.runId);
    const engage = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "recovery",
        requestedListingCount: 1,
        affectedListingCount: 2,
        clampedListingCount: 1,
        recoveryListingCount: 1,
      })
      .mockResolvedValueOnce({
        kind: "engaged",
        requestedListingCount: 1,
        affectedListingCount: 2,
        clampedListingCount: 2,
        recoveryListingCount: 0,
      });
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => darkAuthority()) },
      db: database as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "available", port: { engage, recover: vi.fn() } },
      now: () => "2026-09-10T12:00:00.000Z",
    });
    const input = {
      accountId: "account-owner",
      connectionId: composed.connectionId,
      runId: composed.runId,
      expectedRevision: composed.revision,
    } as const;

    await expect(runtime.retryClamp(input, context)).rejects.toMatchObject({ code: "inbound-clamp-recovery" });
    await expect(runtime.readPanel(input)).resolves.toMatchObject({
      attentionReason: "recovery",
      actions: ["retry-clamp"],
    });

    await expect(runtime.retryClamp(input, context)).resolves.toMatchObject({
      attentionReason: "ready",
      actions: ["download"],
    });
    expect(engage).toHaveBeenCalledTimes(2);
    expect(tcgplayerCsv.claimRun).not.toHaveBeenCalled();
  });

  it("passes the exact Summary receipt and snapshot fence to the producer-owned application proof", async () => {
    const awaiting = {
      ...run(),
      state: "awaiting-verification" as const,
      revision: 3,
      uploadAttemptedAt: "2026-09-10T12:10:00.000Z",
      uploadFileName: "staged-import.csv",
    };
    const tcgplayerCsv = producer(awaiting);
    const verifyRun = vi.fn(
      async (): Promise<ChannelSyncRun> => ({
        ...awaiting,
        state: "applied",
        revision: 4,
      }),
    );
    tcgplayerCsv.verifyRun = verifyRun;
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "not-mounted" },
    });
    const importSummary = {
      fileName: "staged-import.csv",
      dateImportedText: "09/10/2026 7:12 AM CDT",
      numberOfProducts: 1,
      recordedAt: "2026-09-10T12:12:00.000Z",
    };

    await expect(
      runtime.verify(
        {
          accountId: "account-owner",
          connectionId: awaiting.connectionId,
          runId: awaiting.runId,
          expectedRevision: awaiting.revision,
          verificationSnapshotId: "snapshot-newer-staged",
          importSummary,
        },
        context,
      ),
    ).resolves.toMatchObject({ state: "applied", revision: 4 });
    expect(verifyRun).toHaveBeenCalledWith(
      {
        runId: awaiting.runId,
        expectedRevision: awaiting.revision,
        verificationSnapshotId: "snapshot-newer-staged",
        importSummary,
      },
      context,
    );
  });

  it("keeps every stale composed, claimed, and awaiting action zero-write", async () => {
    const composed = run();
    const tcgplayerCsv = producer(composed);
    const engage = vi.fn();
    const recover = vi.fn();
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => liveAuthority()) },
      db: db() as never,
      connections: connections(activeConnection()),
      tcgplayerCsv,
      policies: { resolvePolicy: vi.fn() },
      marketplaceClamp: { kind: "available", port: { engage, recover } },
    });
    const fence = {
      accountId: "account-owner",
      connectionId: composed.connectionId,
      runId: composed.runId,
      expectedRevision: composed.revision + 1,
    };
    await expect(runtime.claimAndDownload(fence, context)).rejects.toMatchObject({ code: "invalid-action" });
    await expect(runtime.retryClamp(fence, context)).rejects.toMatchObject({ code: "invalid-action" });

    tcgplayerCsv.readRun = vi.fn(async () => ({ ...composed, state: "claimed" as const, revision: 2 }));
    const claimedFence = { ...fence, expectedRevision: 3 };
    await expect(runtime.release(claimedFence, context)).rejects.toMatchObject({ code: "invalid-action" });
    await expect(runtime.recordValidationCancellation(claimedFence, context)).rejects.toMatchObject({
      code: "invalid-action",
    });
    await expect(
      runtime.recordUploadAttempt(
        {
          ...claimedFence,
          uploadAttemptedAt: "2026-09-10T12:10:00.000Z",
          fileName: "staged.csv",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid-action" });

    tcgplayerCsv.readRun = vi.fn(async () => ({
      ...composed,
      state: "awaiting-verification" as const,
      revision: 3,
    }));
    await expect(
      runtime.verify(
        {
          ...fence,
          expectedRevision: 4,
          verificationSnapshotId: "snapshot-newer-staged",
          importSummary: {
            fileName: "staged.csv",
            dateImportedText: "09/10/2026",
            numberOfProducts: 1,
            recordedAt: "2026-09-10T12:12:00.000Z",
          },
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "invalid-action" });

    expect(engage).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(tcgplayerCsv.claimRun).not.toHaveBeenCalled();
    expect(tcgplayerCsv.releaseRun).not.toHaveBeenCalled();
    expect(tcgplayerCsv.recordValidationCancellation).not.toHaveBeenCalled();
    expect(tcgplayerCsv.recordUploadAttempt).not.toHaveBeenCalled();
    expect(tcgplayerCsv.verifyRun).not.toHaveBeenCalled();
  });
});

describe("listings a manual sync pauses", () => {
  const input = { accountId: "account-owner", connectionId: "connection-tcg", runId: "run-genuine" };
  const recovery = (heldListingCount = 0) => ({
    kind: heldListingCount ? ("recovery" as const) : ("released" as const),
    examinedListingCount: 1,
    releasedListingCount: heldListingCount ? 0 : 1,
    retainedListingCount: 0,
    recoveryListingCount: heldListingCount,
    heldListingCount,
  });
  const engaged = {
    kind: "engaged" as const,
    requestedListingCount: 1,
    affectedListingCount: 1,
    clampedListingCount: 1,
    recoveryListingCount: 0,
  };

  function setup(
    options: Readonly<{
      runs: readonly ChannelSyncRun[];
      held?: Record<string, string>;
      authority?: typeof liveAuthority;
      connection?: ReturnType<typeof activeConnection> | null;
    }>,
  ) {
    const held = { ...options.held };
    const movedOn = new Set<string>();
    const database = pausedListingsDb(held, movedOn);
    const tcgplayerCsv = producer(options.runs[0]);
    const runs = [...options.runs];
    tcgplayerCsv.readRun = vi.fn(async () => (runs.length > 1 ? runs.shift()! : runs[0]!));
    const engage = vi.fn(async () => engaged);
    const recover = vi.fn(async (_input: Readonly<{ runId: string }>, _context: EventStoreContext) => recovery());
    const runtime = createManualSyncRuntime({
      connectorFeed: { readAuthority: vi.fn(async () => (options.authority ?? liveAuthority)()) },
      db: database as never,
      connections: connections(options.connection === undefined ? activeConnection() : options.connection),
      tcgplayerCsv,
      policies: fallbackPolicies(),
      marketplaceClamp: { kind: "available", port: { engage, recover } },
      now: () => "2026-09-10T12:00:00.000Z",
    });
    return { runtime, held, movedOn, database, tcgplayerCsv, engage, recover };
  }
  const composed = run();
  const claimed: ChannelSyncRun = { ...run(), state: "claimed", revision: 2 };
  const ended: ChannelSyncRun = { ...run(), state: "abandoned", revision: 3 };

  it("downloads without pausing anything while the extension reports sales", async () => {
    const h = setup({ runs: [composed] });
    await expect(h.runtime.claimAndDownload({ ...input, expectedRevision: 1 }, context)).resolves.toMatchObject({
      run: { state: "claimed" },
    });
    expect(h.engage).not.toHaveBeenCalled();
    expect(h.held).toEqual({});
  });

  it("stops asking for a retry once the extension reports sales again", async () => {
    const h = setup({ runs: [composed], held: { "run-genuine": "recovery" } });
    await h.runtime.retryClamp({ ...input, expectedRevision: 1 }, context);
    expect(h.engage).not.toHaveBeenCalled();
    expect(h.held).toEqual({ "run-genuine": "engaged" });
  });

  describe.each(["already-satisfied", "refused"] as const)("with nothing to send (%s)", (memberKind) => {
    const nothing = (base: ChannelSyncRun): ChannelSyncRun => ({
      ...base,
      members: [{ ...base.members[0]!, memberKind, csvRow: null } as never],
    });
    const waiting = nothing(composed);
    const over = nothing(ended);
    const fence = { runId: "run-genuine", expectedRevision: 1 };

    it("ends the run when it is made and pauses nothing", async () => {
      const h = setup({ runs: [over], authority: darkAuthority });
      h.tcgplayerCsv.composeTcgplayerSyncRun = vi.fn(async () => ({
        run: waiting,
        composition: { members: waiting.members, batch: null },
      }));
      h.tcgplayerCsv.endRunWithNothingToSend = vi.fn(async () => over);
      await expect(h.runtime.compose(input, context)).resolves.toMatchObject({
        run: { state: "abandoned" },
        requestedListingCount: 1,
        composedListingCount: 0,
        listingsPaused: false,
        actions: ["ingest-live", "ingest-staged", "compose"],
      });
      expect(h.tcgplayerCsv.endRunWithNothingToSend).toHaveBeenCalledExactlyOnceWith(fence, context);
      expect(h.engage).not.toHaveBeenCalled();
      expect(h.held).toEqual({});
    });

    it.each(["claimAndDownload", "retryClamp"] as const)(
      "ends a run that is still open at %s and puts back what was paused for it",
      async (action) => {
        const h = setup({ runs: [waiting, over], held: { "run-genuine": "engaged" }, authority: darkAuthority });
        h.tcgplayerCsv.endRunWithNothingToSend = vi.fn(async () => over);
        const answer = expect(h.runtime[action]({ ...input, expectedRevision: 1 }, context));
        if (action === "claimAndDownload") await answer.rejects.toMatchObject({ code: "nothing-to-send" });
        else await answer.resolves.toMatchObject({ run: { state: "abandoned" }, listingsPaused: false });
        expect(h.tcgplayerCsv.endRunWithNothingToSend).toHaveBeenCalledExactlyOnceWith(fence, context);
        expect(h.engage).not.toHaveBeenCalled();
        expect(h.tcgplayerCsv.claimRun).not.toHaveBeenCalled();
        expect(h.recover).toHaveBeenCalledOnce();
        expect(h.held).toEqual({ "run-genuine": "released" });
      },
    );
  });

  it("pauses nothing when its file cannot be made", async () => {
    const h = setup({ runs: [composed], authority: darkAuthority });
    h.database.query.mockResolvedValueOnce({ rows: [] });
    await expect(h.runtime.claimAndDownload({ ...input, expectedRevision: 1 }, context)).rejects.toMatchObject({
      code: "invalid-action",
    });
    expect(h.engage).not.toHaveBeenCalled();
    expect(h.held).toEqual({});
  });

  it("records that listings are being paused before it pauses them", async () => {
    const h = setup({ runs: [composed], authority: darkAuthority });
    h.engage.mockImplementation(async () => {
      expect(h.held).toEqual({ "run-genuine": "engaged" });
      throw new Error("no answer");
    });
    await expect(h.runtime.claimAndDownload({ ...input, expectedRevision: 1 }, context)).rejects.toThrow("no answer");
    expect(h.engage).toHaveBeenCalledOnce();
    expect(h.tcgplayerCsv.claimRun).not.toHaveBeenCalled();
    expect(h.held).toEqual({ "run-genuine": "engaged" });
  });

  it("pauses nothing for a run whose record is already at a later revision", async () => {
    // The run ended and its listings are back on sale, but its row is being rebuilt and shows an older state.
    const h = setup({ runs: [composed], held: { "run-genuine": "released" }, authority: darkAuthority });
    h.movedOn.add("run-genuine");
    for (const action of ["claimAndDownload", "retryClamp"] as const)
      await expect(h.runtime[action]({ ...input, expectedRevision: 1 }, context)).rejects.toMatchObject({
        code: "invalid-action",
      });
    expect(h.engage).not.toHaveBeenCalled();
    expect(h.tcgplayerCsv.claimRun).not.toHaveBeenCalled();
    expect(h.held).toEqual({ "run-genuine": "released" });
  });

  it.each([
    ["answers", { recover: async () => recovery() }, "released"],
    ["does not answer", { recover: async () => Promise.reject(new Error("no answer")) }, "engaged"],
  ] as const)(
    "puts back what was paused after the run had ended, when Marketplace %s",
    async (_case, outcome, state) => {
      const h = setup({ runs: [composed, ended], authority: darkAuthority });
      h.recover.mockImplementation(outcome.recover);
      h.engage.mockImplementation(async () => {
        // It ends and puts its listings back while some are still being paused.
        h.held["run-genuine"] = "released";
        h.movedOn.add("run-genuine");
        return engaged;
      });
      await expect(h.runtime.retryClamp({ ...input, expectedRevision: 1 }, context)).rejects.toMatchObject({
        code: "invalid-action",
      });
      expect(h.recover).toHaveBeenCalledOnce();
      expect(h.held).toEqual({ "run-genuine": state });
    },
  );

  it.each([
    ["release", "releaseRun"],
    ["recordValidationCancellation", "recordValidationCancellation"],
  ] as const)("puts them back after %s, which stands even when some stay paused", async (action, command) => {
    const outcomes = [
      { recover: async () => recovery(), state: "released" },
      { recover: async () => recovery(1), state: "engaged" },
      { recover: async () => Promise.reject(new Error("no answer")), state: "engaged" },
    ];
    for (const outcome of outcomes) {
      const h = setup({ runs: [claimed, ended], held: { "run-genuine": "engaged" } });
      const settle = vi.fn(async () => ended);
      h.tcgplayerCsv[command] = settle;
      h.recover.mockImplementation(outcome.recover);
      await expect(h.runtime[action]({ ...input, expectedRevision: 2 }, context)).resolves.toBe(ended);
      expect(settle).toHaveBeenCalledBefore(h.recover);
      expect(h.recover).toHaveBeenCalledExactlyOnceWith({ ...input, listingIds: ["listing-1"] }, context);
      expect(h.held).toEqual({ "run-genuine": outcome.state });
    }
  });

  it("asks Marketplace for nothing when the run paused nothing", async () => {
    const h = setup({ runs: [claimed, ended] });
    h.tcgplayerCsv.releaseRun = vi.fn(async () => ended);
    await h.runtime.release({ ...input, expectedRevision: 2 }, context);
    expect(h.recover).not.toHaveBeenCalled();
  });

  it.each([
    { name: "ended meanwhile", reread: ended, puts: 1 },
    { name: "another tab claimed", reread: claimed, puts: 0 },
  ])("after a claim that fails on a run $name, puts back $puts", async ({ reread, puts }) => {
    const h = setup({ runs: [composed, reread], authority: darkAuthority });
    h.tcgplayerCsv.claimRun = vi.fn(async () => Promise.reject(new Error("stale")));
    await expect(h.runtime.claimAndDownload({ ...input, expectedRevision: 1 }, context)).rejects.toThrow("stale");
    expect(h.recover).toHaveBeenCalledTimes(puts);
    expect(h.held).toEqual({ "run-genuine": puts ? "released" : "engaged" });
  });

  it("puts them back when the seller asks, even on a disconnected channel, and does nothing the second time", async () => {
    const h = setup({
      runs: [ended],
      held: { "run-genuine": "engaged" },
      authority: darkAuthority,
      connection: { ...activeConnection(), status: "disconnected" as never },
    });
    const { runId: _, ...connection } = input;
    await expect(h.runtime.readPanel(connection)).resolves.toMatchObject({
      listingsPaused: true,
      actions: ["resume-listings"],
    });
    await expect(h.runtime.resumeListings(connection, context)).resolves.toMatchObject({
      listingsPaused: false,
      actions: [],
    });
    await h.runtime.resumeListings(connection, context);
    expect(h.recover).toHaveBeenCalledOnce();
  });

  it("refuses to put listings back for a connection the seller does not have", async () => {
    const h = setup({ runs: [ended], held: { "run-genuine": "engaged" }, connection: null });
    await expect(h.runtime.resumeListings(input, context)).rejects.toMatchObject({ code: "connection-not-found" });
    expect(h.recover).not.toHaveBeenCalled();
  });

  it("lets one run that fails hold up no other, then reports it", async () => {
    const h = setup({ runs: [ended], held: { "run-1": "engaged", "run-2": "engaged" } });
    h.recover.mockImplementation(async ({ runId }) => {
      if (runId === "run-1") throw new Error("no answer");
      return recovery();
    });
    const scope = vi.fn(() => context);
    await expect(h.runtime.resumeEndedRuns(scope)).rejects.toThrow("no answer");
    expect(h.held).toEqual({ "run-1": "engaged", "run-2": "released" });
    expect(scope.mock.calls).toEqual([["account-owner"], ["account-owner"]]);
    expect(h.database.query).toHaveBeenCalledWith(
      "UPDATE channels_manual_sync_clamp_status SET updated_at=now() WHERE run_id=$1",
      ["run-1"],
    );
    h.recover.mockResolvedValue(recovery());
    await expect(h.runtime.resumeEndedRuns(scope)).resolves.toBe(1);
    await expect(h.runtime.resumeEndedRuns(scope)).resolves.toBe(0);
  });
});

function darkAuthority() {
  return { ...liveAuthority(), inbound: "revoked" as const, grant: null };
}

function activeConnection() {
  return {
    connectionId: "connection-tcg",
    providerKey: "tcgplayer",
    environment: "production" as const,
    status: "active" as const,
    createdAt: "2026-09-10T11:00:00.000Z",
    allowedActions: ["pause", "disconnect"] as const,
    storageLocationIds: ["location-tcg"],
  };
}

function connections(connection: ReturnType<typeof activeConnection> | null): ChannelConnectionServices {
  const unavailable = async (): Promise<never> => Promise.reject(new Error("not reached"));
  return {
    connectChannel: unavailable,
    activateChannelConnection: unavailable,
    pauseChannelConnection: unavailable,
    resumeChannelConnection: unavailable,
    disconnectChannelConnection: unavailable,
    getConnection: vi.fn(async () => connection),
    listConnections: unavailable,
    projectors: [],
  };
}

function fallbackPolicies() {
  return {
    resolvePolicy: vi.fn(async (definition: { policyKey: string }) => ({
      value:
        definition.policyKey === "channels.tcgplayer-manual-claim-lease"
          ? { leaseMs: 60_000 }
          : { maxRowsPerBatch: 500 },
      source: "fallback",
      documentId: null,
      effectiveFrom: null,
      effectiveUntil: null,
      resolvedAt: "2026-09-10T12:00:00.000Z",
    })) as never,
  };
}

function producer(read: ChannelSyncRun | null = null): TcgplayerCsvServices {
  const notReached = vi.fn(async (): Promise<never> => {
    throw new Error("not reached");
  });
  return {
    ingestTcgplayerExportSnapshot: notReached,
    composeTcgplayerSyncRun: vi.fn(async () => null),
    bindConnectorReadbackRun: notReached,
    admitConnectorReadbackMove: notReached,
    claimRun: vi.fn(async (): Promise<ChannelSyncRun> => ({ ...read!, state: "claimed", revision: 2 })),
    releaseRun: notReached,
    recordUploadAttempt: notReached,
    recordValidationCancellation: notReached,
    verifyRun: notReached,
    supersedeRun: notReached,
    observeNewerBasis: notReached,
    settleReservationLeaseExpiry: notReached,
    endRunWithNothingToSend: notReached,
    readLatestSnapshotRows: notReached,
    readRun: vi.fn(async () => read),
    projectors: [],
  };
}

function db() {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("SELECT csv_header"))
        return { rows: [{ csv_header: ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price"] }] };
      return { rows: [], rowCount: 1 };
    }),
  };
}

/** Runs that hold listings paused, by run id, and those whose record is at a later revision than the caller's. */
function pausedListingsDb(held: Record<string, string>, movedOn: ReadonlySet<string>) {
  return {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      const runId = String(parameters[0]);
      if (sql.includes("SELECT csv_header"))
        return { rows: [{ csv_header: ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price"] }] };
      if (sql.includes("INSERT INTO channels_manual_sync_clamp_status")) {
        if (movedOn.has(runId)) return { rows: [], rowCount: 0 };
        held[runId] = String(parameters[4]);
      }
      if (sql.includes("AND state='released' RETURNING run_id")) {
        if (held[runId] !== "released") return { rows: [], rowCount: 0 };
        held[runId] = "engaged";
        return { rows: [{ run_id: runId }], rowCount: 1 };
      }
      if (sql.includes("SET state=$4")) held[runId] = String(parameters[3]);
      if (sql.includes("AND state='recovery'") && held[runId] === "recovery") held[runId] = "engaged";
      if (sql.includes("SELECT 1 FROM channels_manual_sync_clamp_status WHERE run_id=$1"))
        return { rows: held[runId] ? [{}] : [] };
      if (sql.includes("channels_manual_sync_clamp_status AS held"))
        return {
          rows: Object.keys(held)
            .filter((run) => held[run] !== "released")
            .map((run) => ({ run_id: run, connection_id: "connection-tcg", account_id: "account-owner" })),
        };
      if (sql.includes("SELECT run_id FROM channel_sync_runs")) return { rows: [{ run_id: "run-genuine" }] };
      return { rows: [], rowCount: 1 };
    }),
  };
}

function statefulPanelDb(runId: string) {
  let clampState: string | null = null;
  return {
    query: vi.fn(async (sql: string, parameters?: readonly unknown[]) => {
      if (sql.includes("SELECT run_id FROM channel_sync_runs")) return { rows: [{ run_id: runId }] };
      if (sql.includes("SELECT state FROM channels_manual_sync_clamp_status")) {
        return { rows: clampState ? [{ state: clampState }] : [] };
      }
      if (sql.includes("INSERT INTO channels_manual_sync_clamp_status")) {
        clampState = String(parameters?.[4]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SELECT csv_header")) {
        return { rows: [{ csv_header: ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price"] }] };
      }
      return { rows: [], rowCount: 1 };
    }),
  };
}

function run(): ChannelSyncRun {
  return {
    runId: "run-genuine",
    revision: 1,
    sequence: 1,
    connectionId: "connection-tcg",
    providerKey: "tcgplayer",
    reservationId: "reservation-1",
    claimant: { claimantKind: "manual", claimantId: "seller" },
    leaseExpiresAt: "2026-09-10T12:30:00Z",
    manualClaimLeasePolicySnapshot: null,
    state: "composed",
    basisSnapshotId: "snapshot-1",
    basisSnapshotGeneration: 1,
    basisKind: "snapshot",
    basisDigest: null,
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
    stagedReadback: null,
    createdAt: "2026-09-10T12:00:00Z",
    updatedAt: "2026-09-10T12:00:00Z",
    membershipCompleteness: { kind: "complete", total: 1 },
    members: [
      {
        operationId: "operation-1",
        attemptId: "attempt-1",
        claimGeneration: 1,
        reservationId: "reservation-1",
        channelListingId: "channel-listing-1",
        listingId: "listing-1",
        desiredStateSequence: 1,
        listingRevision: 1,
        payloadDigest: "a".repeat(64),
        ordinal: 0,
        memberKind: "composed",
        externalKey: "product:1",
        conditionText: "Near Mint",
        basisSnapshotId: "snapshot-1",
        basisSnapshotGeneration: 1,
        basisTotalQuantity: 2,
        basisPriceAmountMinor: 100,
        targetQuantity: 1,
        targetPriceAmountMinor: 125,
        csvRow: { "TCGplayer Id": "1", "Add to Quantity": "-1", "TCG Marketplace Price": "1.25" },
        refusalReason: null,
        mappingDimension: null,
        mappingSourceKey: null,
      },
    ],
  };
}
