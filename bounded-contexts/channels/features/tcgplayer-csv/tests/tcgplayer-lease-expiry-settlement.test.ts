import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createTcgplayerCsvRuntime, type TcgplayerCsvRuntimeDependencies } from "../api/runtime";
import { digestChannelSyncRunMembers } from "../domain/digest";

// The exported lease-expiry settlement follows the run law: a run that may already have written settles
// unknown, never abandoned. Issue: https://github.com/chase-sets/chase-sets/issues/12495
function runRow(state: string) {
  const awaitingLive = state === "awaiting-live-verification";
  return {
    run_id: "run-lease",
    revision: awaitingLive ? 1 : 0,
    sequence: 1,
    connection_id: "connection-lease",
    reservation_id: "reservation-lease",
    claimant_kind: "connector",
    claimant_id: "pairing-lease",
    lease_expires_at: "2026-12-17T00:10:00.000Z",
    manual_claim_lease_policy_snapshot: null,
    state,
    basis_kind: "connector-readback",
    basis_snapshot_id: null,
    basis_snapshot_generation: null,
    basis_digest: "a".repeat(64),
    staged_readback: awaitingLive ? { kind: "applied", counts: { preRows: 0, postRows: 0, members: 0 } } : null,
    move_attempted_at: awaitingLive ? "2026-12-17T00:05:00.000Z" : null,
    live_readback: null,
    verification_snapshot_id: null,
    verification_snapshot_generation: null,
    upload_attempted_at: "2026-12-17T00:04:00.000Z",
    upload_file_name: null,
    import_summary: null,
    created_at: "2026-12-17T00:00:00.000Z",
    updated_at: "2026-12-17T00:05:00.000Z",
    member_count: 0,
    member_digest: digestChannelSyncRunMembers([]),
  };
}

async function settleExpiry(state: string) {
  const row = runRow(state);
  const db = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM channel_sync_runs")) return { rows: [row], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
    connect: vi.fn(),
  } as unknown as PgTransactionalPool;
  const reportClaimedOperationOutcomes = vi.fn(async () => undefined);
  const runtime = createTcgplayerCsvRuntime({
    db,
    outboundSync: { reportClaimedOperationOutcomes },
  } as unknown as TcgplayerCsvRuntimeDependencies);
  await runtime.settleReservationLeaseExpiry({ runId: row.run_id, expectedRevision: row.revision });
  const [report] = reportClaimedOperationOutcomes.mock.calls[0] as unknown as [
    { runSettlement: { fromState: string; toState: string } },
  ];
  return report.runSettlement;
}

describe("reservation lease expiry settlement", () => {
  it("settles an admitted Live move unknown, never abandoned", async () => {
    await expect(settleExpiry("awaiting-live-verification")).resolves.toMatchObject({
      fromState: "awaiting-live-verification",
      toState: "application-unknown",
    });
  });

  it("keeps the Staged-awaiting run unknown and a claimed run abandoned", async () => {
    await expect(settleExpiry("awaiting-verification")).resolves.toMatchObject({ toState: "application-unknown" });
    await expect(settleExpiry("claimed")).resolves.toMatchObject({ toState: "abandoned" });
  });
});
