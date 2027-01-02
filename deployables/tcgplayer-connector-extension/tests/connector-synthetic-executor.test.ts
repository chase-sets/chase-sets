import type { composeConnectorBackground } from "../src/compose";
import { afterEach, expect, it, vi } from "vitest";
import { syntheticExecutor } from "../__tests__/harness/executors.harness";

type ConnectorExecutor = ReturnType<Parameters<typeof composeConnectorBackground>[0]["executors"]>[number];
type OperationUnit = Parameters<ConnectorExecutor["dispatchOnce"]>[0];
type OperationAttempt = OperationUnit["members"][number];

afterEach(() => vi.unstubAllGlobals());

it.each(["operation", "reservation"] as const)(
  "synthetic %s executor refuses a live export before transport",
  async (unit) => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const at = "2026-10-09T00:00:00.000Z";
    const attempt: OperationAttempt = {
      schemaVersion: 1,
      connectionId: "connection_synthetic",
      revision: 1,
      operationId: "synthetic-live-export",
      attemptId: "synthetic-attempt",
      claimGeneration: 1,
      reservationId: "synthetic-reservation",
      leaseExpiresAt: "2026-10-09T00:30:00.000Z",
      payloadDigest: "0".repeat(64),
      state: "prepared",
      preparedAt: at,
      operationKind: "tcgplayer-live-export",
      scheduleGeneration: 1,
      payload: {
        kind: "live-export",
        version: 1,
        connectionId: "connection_synthetic",
        exportId: `cxpl_${"0".repeat(40)}`,
        scheduleGeneration: 1,
        parserProfile: { id: "tcgplayer-live-export/v1", headerSha256: "0".repeat(64) },
        limits: { maxBytes: 1_048_576, maxRecords: 1_000 },
        bounds: { budgetMs: 110_000, fetchTimeoutMs: 60_000, postTimeoutMs: 10_000, reportTimeoutMs: 10_000 },
      },
    };
    const executor = syntheticExecutor(unit);
    const work: OperationUnit = {
      members: [attempt],
      reservation: {
        schemaVersion: 1,
        connectionId: attempt.connectionId,
        revision: 1,
        reservationId: attempt.reservationId,
        executorKey: executor.key,
        reservedAt: at,
        leaseExpiresAt: attempt.leaseExpiresAt,
        memberOperationIds: [attempt.operationId],
        phase: "prepared",
      },
    };
    await expect(executor.prepare(work)).rejects.toThrow("synthetic-executor-unsupported-operation");
    await expect(executor.dispatchOnce(work, new AbortController().signal)).rejects.toThrow(
      "synthetic-executor-unsupported-operation",
    );
    for (const proof of [false, true]) {
      vi.stubGlobal("__connectorSyntheticProof", proof);
      await expect(executor.reconcileAmbiguous!(work)).rejects.toThrow("synthetic-executor-unsupported-operation");
    }
    expect(request).not.toHaveBeenCalled();
  },
);
