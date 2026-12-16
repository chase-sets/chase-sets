import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerCsvSchemaMigrations } from "../../tcgplayer-csv/read-model/schema";
import { describeDb, target, transportDatabase } from "./transport-test-support";

// A connector-composed Staged run is bound through the production report route before the first write,
// and settles only as itself. Issue: https://github.com/chase-sets/chase-sets/issues/12623
describeDb("staged-import-run-binding (synthetic, no provider authority)", () => {
  const h = transportDatabase("staged_run_binding_12623");
  const header = ["TCGplayer Id", "Product Line", "Condition", "Add to Quantity", "TCG Marketplace Price"];
  const externalKey = "product:bound-listing";
  const externalListingId = tcgplayerExternalListingId(externalKey, "Near Mint");

  async function claim(): Promise<ClaimedOperationReservation> {
    await h.enqueue("bound-listing");
    const response = await h.request("claim", { capabilities: ["publish"] });
    expect(response.status).toBe(200);
    const work = (await response.json()).reservation as ClaimedOperationReservation | null;
    expect(work?.operations).toHaveLength(1);
    // The seller's own current link for exactly this claimed desire, as a prior Staged read would find it.
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$1 WHERE connection_id=$2", [
      externalListingId,
      target.connectionId,
    ]);
    return work!;
  }
  /** The extension's own composed basis run for one member Staged at `basisQuantity`, digested as it digests it. */
  function binding(work: ClaimedOperationReservation, basisQuantity: number, digest?: string) {
    const operation = work.operations[0]!;
    if (operation.payload.kind !== "draft") throw new Error("missing-draft");
    const targetQuantity = operation.payload.draft.quantity;
    const targetPriceAmountMinor = operation.payload.draft.price.amountMinor;
    const members = [
      {
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        payloadDigest: operation.payloadDigest,
        externalListingId,
        targetQuantity,
        targetPriceAmountMinor,
        externalKey,
        basisTotalQuantity: basisQuantity,
        basisPriceAmountMinor: targetPriceAmountMinor,
        csvRow: {
          "TCGplayer Id": "101",
          "Product Line": "Magic",
          Condition: "Near Mint",
          "Add to Quantity": String(targetQuantity - basisQuantity),
          "TCG Marketplace Price": formatTcgplayerMinorUnits(targetPriceAmountMinor),
        },
      },
    ];
    const document = {
      connectionId: target.connectionId,
      reservationId: work.reservationId,
      pairingId: h.pairingId,
      members,
      composedRows: members.map((member) => member.csvRow),
    };
    return {
      reservationId: work.reservationId,
      stagedRun: {
        batchDigest: digest ?? createHash("sha256").update(canonicalJson(document)).digest("hex"),
        csvHeader: header,
        members,
      },
    };
  }
  function settlement(
    work: ClaimedOperationReservation,
    runId: string,
    toState: "application-unknown" | "applied",
    verdict: "applied" | "outcome-unknown" = toState === "applied" ? "applied" : "outcome-unknown",
  ): Record<string, unknown> {
    return {
      reservationId: work.reservationId,
      outcomes: work.operations.map((operation) => ({
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        outcome: { kind: "outcome-unknown" },
      })),
      runSettlement: {
        runId,
        expectedRunRevision: 0,
        fromState: "awaiting-verification",
        toState,
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback:
          verdict === "applied"
            ? { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } }
            : { kind: "outcome-unknown", reason: "non-member-drift", counts: { preRows: 1, postRows: 1, members: 1 } },
      },
    };
  }
  const runs = async () =>
    (
      await h.db.query<{
        run_id: string;
        revision: string;
        state: string;
        basis_kind: string;
        basis_digest: string | null;
        basis_snapshot_id: string | null;
        upload_recorded: boolean;
        staged_readback: unknown;
      }>(
        `SELECT run_id,revision::text,state,basis_kind,basis_digest,basis_snapshot_id,
                upload_attempted_at IS NOT NULL AS upload_recorded,staged_readback
           FROM channel_sync_runs WHERE connection_id=$1 ORDER BY sequence`,
        [target.connectionId],
      )
    ).rows;

  it("binds once before any write, answers an identical replay, and refuses every other binding", async () => {
    const work = await claim();
    // Refused before anything is bound: a digest the server does not recompute, and a reservation it does not hold.
    expect((await h.request("report", binding(work, 0, "f".repeat(64)))).status).toBe(400);
    expect((await h.request("report", { ...binding(work, 0), reservationId: "reservation-missing" })).status).toBe(409);
    expect(await runs()).toEqual([]);

    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    expect(await runs()).toEqual([
      {
        run_id: runId,
        revision: "0",
        state: "awaiting-verification",
        basis_kind: "connector-readback",
        basis_digest: bound.stagedRun.batchDigest,
        basis_snapshot_id: null,
        upload_recorded: true,
        staged_readback: null,
      },
    ]);
    expect(
      (
        await h.db.query(
          "SELECT member_kind,basis_snapshot_id,csv_row_json IS NOT NULL AS composed FROM channel_sync_run_rows WHERE run_id=$1",
          [runId],
        )
      ).rows,
    ).toEqual([{ member_kind: "composed", basis_snapshot_id: null, composed: true }]);

    // A lost bind response is retried against the same run; a different basis for the same reservation is stale.
    expect((await h.request("report", bound)).status).toBe(200);
    expect((await h.request("report", binding(work, 2))).status).toBe(409);
    // A replay naming the bound digest over different members is not identical: the server recomputes it.
    const forgedReplay = { ...bound, stagedRun: { ...bound.stagedRun, members: binding(work, 2).stagedRun.members } };
    expect((await h.request("report", forgedReplay)).status).toBe(409);
    expect(await runs()).toHaveLength(1);
  });

  it("settles the bound run only as an unknown Staged outcome, never as publication", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    // A Staged-applied verdict is not a publication result, so the bound run refuses it.
    expect((await h.request("report", settlement(work, runId, "applied"))).status).toBe(400);
    expect((await runs())[0]).toMatchObject({ state: "awaiting-verification", revision: "0", staged_readback: null });

    expect((await h.request("report", settlement(work, runId, "application-unknown"))).status).toBe(200);
    expect((await runs())[0]).toMatchObject({
      run_id: runId,
      revision: "1",
      state: "application-unknown",
      staged_readback: {
        kind: "outcome-unknown",
        reason: "non-member-drift",
        counts: { preRows: 1, postRows: 1, members: 1 },
      },
    });
    // A connector-readback run never becomes the applied membership a snapshot reconciliation reads.
    expect(
      (
        await h.db.query(
          "SELECT count(*)::int AS applied FROM channel_sync_runs WHERE connection_id=$1 AND state='applied'",
          [target.connectionId],
        )
      ).rows,
    ).toEqual([{ applied: 0 }]);
  });

  it("settles a fully staged bracket as unknown, keeping its applied Staged verdict as evidence", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    // https://github.com/chase-sets/chase-sets/issues/12623: the target stays unknown, never derived as applied.
    expect((await h.request("report", settlement(work, runId, "application-unknown", "applied"))).status).toBe(200);
    expect((await runs())[0]).toMatchObject({
      run_id: runId,
      revision: "1",
      state: "application-unknown",
      staged_readback: { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } },
    });
    // A settled run is never re-answered as bound, so a late replay cannot reopen writes against it.
    expect((await h.request("report", bound)).status).toBe(409);
    expect(await runs()).toHaveLength(1);
  });

  it("re-runs the connector-readback migration idempotently and leaves its checks validated", async () => {
    const migration = tcgplayerCsvSchemaMigrations.find(
      (row) => row.migrationId === "20261215_channels_connector_readback_runs",
    );
    if (!migration) throw new Error("missing-connector-readback-migration");
    await withPgTransaction(h.db, async (db) => {
      for (const statement of migration.statements) await db.query(statement);
    });
    expect(
      (
        await h.db.query(
          `SELECT conname,convalidated FROM pg_constraint
            WHERE conname IN ('channel_sync_runs_basis_check','channel_sync_runs_staged_readback_check',
                              'channel_sync_run_rows_member_proof_check')
            ORDER BY conname`,
        )
      ).rows,
    ).toEqual([
      { conname: "channel_sync_run_rows_member_proof_check", convalidated: true },
      { conname: "channel_sync_runs_basis_check", convalidated: true },
      { conname: "channel_sync_runs_staged_readback_check", convalidated: true },
    ]);
  });
});
