import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { ClaimedOperationReservation } from "../../outbound-sync/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { formatTcgplayerMinorUnits } from "../../tcgplayer-csv/domain/csv";
import { lockConnectorReadbackRunOperations } from "../../tcgplayer-csv/read-model/queries";
import { tcgplayerCsvSchemaMigrations } from "../../tcgplayer-csv/read-model/schema";
import { readStagedLiveBasis } from "../api/staged-live-basis";
import { describeDb, target, transportDatabase } from "./transport-test-support";

// A connector-composed Staged run is bound through the production report route before the first write,
// and settles only as itself. Issue: https://github.com/chase-sets/chase-sets/issues/12623
describeDb("staged-import-run-binding (synthetic, no provider authority)", () => {
  const h = transportDatabase("staged_run_binding_12623");
  const header = ["TCGplayer Id", "Product Line", "Condition", "Add to Quantity", "TCG Marketplace Price"];
  const externalKey = "product:bound-listing";
  const externalListingId = tcgplayerExternalListingId(externalKey, "Near Mint");
  /** The TCGplayer seller this connection answers for, as order history or market evidence bound it. */
  const sellerDigest = "5".repeat(64);

  // Every run here offers more than TCGplayer shows; held-raises.db.test.ts covers when that has to wait.
  beforeEach(() => h.allowRaises());

  async function claim(quantity?: number): Promise<ClaimedOperationReservation> {
    await h.enqueue("bound-listing", undefined, "publish", quantity);
    const response = await h.request("claim", { capabilities: ["publish"] });
    expect(response.status).toBe(200);
    const work = (await response.json()).reservation as ClaimedOperationReservation | null;
    expect(work?.operations).toHaveLength(1);
    // The seller's own current link for exactly this claimed desire, as a prior Staged read would find it.
    await h.db.query("UPDATE channels_channel_listing_links SET external_listing_id=$1 WHERE connection_id=$2", [
      externalListingId,
      target.connectionId,
    ]);
    await h.db.query(
      `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
       VALUES ($1,$2,$3,now()) ON CONFLICT (connection_id) DO NOTHING`,
      [target.connectionId, target.accountId, sellerDigest],
    );
    return work!;
  }
  /**
   * The extension's own composed basis run for one member Live at `basisQuantity` with `pending` more already waiting
   * in Staged, digested as it digests it.
   */
  function binding(work: ClaimedOperationReservation, basisQuantity: number, digest?: string, pending = 0) {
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
          "Add to Quantity": String(targetQuantity - basisQuantity - pending),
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
      seller: sellerDigest,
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
    toState: "application-unknown" | "applied" | "staged-applied",
    verdict: "applied" | "outcome-unknown" = toState === "application-unknown" ? "outcome-unknown" : "applied",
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
        move_recorded: boolean;
        live_readback: unknown;
      }>(
        `SELECT run_id,revision::text,state,basis_kind,basis_digest,basis_snapshot_id,
                upload_attempted_at IS NOT NULL AS upload_recorded,staged_readback,
                move_attempted_at IS NOT NULL AS move_recorded,live_readback
           FROM channel_sync_runs WHERE connection_id=$1 ORDER BY sequence`,
        [target.connectionId],
      )
    ).rows;

  // Issue: https://github.com/chase-sets/chase-sets/issues/12625
  it("refuses to bind a run for a seller the connection does not answer for", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    // Another seller is signed in to TCGplayer: refused as invalid input, before anything is bound.
    expect((await h.request("report", { ...bound, seller: "6".repeat(64) })).status).toBe(400);
    expect(await runs()).toEqual([]);
    // No seller has been confirmed for the connection yet, so the first binding never happens on a write.
    await h.db.query("DELETE FROM channel_tcgplayer_seller_bindings WHERE connection_id=$1", [target.connectionId]);
    expect((await h.request("report", bound)).status).toBe(400);
    expect(await runs()).toEqual([]);
  });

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
        move_recorded: false,
        live_readback: null,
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

  it("settles a fully staged bracket Staged-applied, keeping its applied Staged verdict as evidence", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    // https://github.com/chase-sets/chase-sets/issues/12495: a proven bracket is Staged-applied, never Live applied
    // and no longer conflated with an unknown result; every listing stays unknown.
    expect([400, 409]).toContain(
      (await h.request("report", settlement(work, runId, "application-unknown", "applied"))).status,
    );
    expect((await h.request("report", settlement(work, runId, "staged-applied"))).status).toBe(200);
    expect((await runs())[0]).toMatchObject({
      run_id: runId,
      revision: "1",
      state: "staged-applied",
      staged_readback: { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } },
      move_recorded: false,
      live_readback: null,
    });
    // A settled run is never re-answered as bound, so a late replay cannot reopen writes against it.
    expect((await h.request("report", bound)).status).toBe(409);
    expect(await runs()).toHaveLength(1);
  });

  // Move to Live: journaled once on the server before the extension sends it, and Live applied only from a
  // fresh Live readback. Issue: https://github.com/chase-sets/chase-sets/issues/12495
  const stagedApplied = { kind: "applied", counts: { preRows: 1, postRows: 1, members: 1 } };
  const admission = (work: ClaimedOperationReservation, runId: string, stagedReadback: unknown = stagedApplied) => ({
    reservationId: work.reservationId,
    liveMove: { runId, stagedReadback },
  });
  function liveSettlement(work: ClaimedOperationReservation, runId: string, live: Record<string, unknown> | undefined) {
    const applied = live?.kind === "applied";
    return {
      reservationId: work.reservationId,
      outcomes: work.operations.map((operation) => ({
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        claimGeneration: operation.claimGeneration,
        desiredStateSequence: operation.desiredStateSequence,
        outcome: applied
          ? { kind: "applied", result: { kind: "succeeded", externalListingId } }
          : { kind: "outcome-unknown" },
      })),
      runSettlement: {
        runId,
        expectedRunRevision: 1,
        fromState: "awaiting-live-verification",
        toState: applied ? "applied" : "application-unknown",
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback: null,
        ...(live ? { liveReadback: live } : {}),
      },
    };
  }
  const liveApplied = { kind: "applied", counts: { postRows: 1, members: 1, soldUnits: 0 } };

  it("journals one Live move after the bind and settles Live applied only from a Live verdict", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    // An unproven Staged verdict never admits a move.
    const unknownVerdict = { kind: "outcome-unknown", reason: "non-member-drift", counts: stagedApplied.counts };
    expect([400, 409]).toContain((await h.request("report", admission(work, runId, unknownVerdict))).status);
    expect((await runs())[0]).toMatchObject({ state: "awaiting-verification", revision: "0", move_recorded: false });

    expect((await h.request("report", admission(work, runId))).status).toBe(200);
    expect((await runs())[0]).toMatchObject({
      state: "awaiting-live-verification",
      revision: "1",
      staged_readback: stagedApplied,
      move_recorded: true,
      live_readback: null,
    });
    // Write-once: a second admission, a Staged settlement and an unproven Live result are all refused.
    expect((await h.request("report", admission(work, runId))).status).toBe(409);
    expect([400, 409]).toContain((await h.request("report", settlement(work, runId, "staged-applied"))).status);
    expect([400, 409]).toContain((await h.request("report", liveSettlement(work, runId, undefined))).status);
    expect((await runs())[0]).toMatchObject({ state: "awaiting-live-verification", revision: "1" });

    expect((await h.request("report", liveSettlement(work, runId, liveApplied))).status).toBe(200);
    expect((await runs())[0]).toMatchObject({
      state: "applied",
      revision: "2",
      staged_readback: stagedApplied,
      move_recorded: true,
      live_readback: liveApplied,
    });
    // A settled run admits no further move.
    expect((await h.request("report", admission(work, runId))).status).toBe(409);
  });

  it("settles an admitted move whose Live readback did not prove it as unknown, keeping the Live verdict", async () => {
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    expect((await h.request("report", admission(work, runId))).status).toBe(200);
    const unproven = { kind: "outcome-unknown", reason: "sales-unaccounted", counts: liveApplied.counts };
    // An unproven Live verdict cannot settle applied.
    const forged = liveSettlement(work, runId, unproven);
    expect([400, 409]).toContain(
      (await h.request("report", { ...forged, runSettlement: { ...forged.runSettlement, toState: "applied" } })).status,
    );
    expect((await h.request("report", forged)).status).toBe(200);
    expect((await runs())[0]).toMatchObject({ state: "application-unknown", live_readback: unproven });
  });

  it("sends a lower quantity soon after a move, once Live was read again for it", async () => {
    const minutes = async (count: number) => {
      for (let left = count; left > 0; left -= 10) {
        vi.setSystemTime(Date.now() + Math.min(left, 10) * 60_000);
        await h.refresh();
      }
    };
    const schedule = () => h.services.outboundSync.scheduleDueLiveExports({ registry: channelProviderRegistry });
    let generation = 0;
    /** The extension reads Live, and what it read is stored. */
    const readLive = async (quantity: number) => {
      const asked = await h.request("claim", { capabilities: ["tcgplayer-live-export"] });
      const { reservationId, operations } = (await asked.json()).reservation;
      const [{ operationKind, operationId, attemptId, claimGeneration, exportId, payloadDigest }] = operations;
      const capturedAt = new Date().toISOString();
      const outcome = {
        ...{ kind: "live-export-complete", exportId, fileSha256: "a".repeat(64), capturedAt, parsedRowCount: 1 },
        externalReference: "synthetic-export",
      };
      const outcomes = [{ operationKind, operationId, attemptId, claimGeneration, exportId, payloadDigest, outcome }];
      expect((await h.request("report", { reservationId, outcomes })).status).toBe(200);
      generation += 1;
      const snapshot = [`live_after_move_${generation}`, generation, target.connectionId, capturedAt];
      await h.db.query(
        `INSERT INTO channel_inventory_snapshots
           (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',1,'unverified',$4,$4,'connector-captured')`,
        snapshot,
      );
      await h.db.query(
        `INSERT INTO channel_inventory_snapshot_rows
           (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
            pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
         VALUES ($1,$2,$3,'tcgplayer','live',$5,'Near Mint',$6,0,'1.00',100,'USD','{}'::jsonb,2,$4,$4,'connector-captured')`,
        [...snapshot, externalKey, quantity],
      );
    };
    const liveBasis = async () =>
      (
        await readStagedLiveBasis(h.db, {
          connectionId: target.connectionId,
          at: new Date().toISOString(),
          members: [{ channelListingId: "channel_bound-listing", externalListingId }],
        })
      ).get("channel_bound-listing")!.liveBasis;
    const next = async (): Promise<ClaimedOperationReservation | null> =>
      (await (await h.request("claim", { capabilities: ["publish"] })).json()).reservation;
    const hold = async (work: ClaimedOperationReservation) => {
      const held = { kind: "abandoned", reason: "staged-liveSnapshot" };
      const outcomes = work.operations.map(({ operationId, attemptId, claimGeneration, desiredStateSequence }) => ({
        ...{ operationId, attemptId, claimGeneration, desiredStateSequence },
        outcome: held,
      }));
      expect((await h.request("report", { reservationId: work.reservationId, outcomes })).status).toBe(200);
    };

    expect(await schedule()).toBe(1);
    await readLive(0);
    await minutes(40);
    await h.allowRaises();
    // Three copies go on sale on TCGplayer.
    const work = await claim(3);
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    expect((await h.request("report", admission(work, runId))).status).toBe(200);
    expect((await h.request("report", liveSettlement(work, runId, liveApplied))).status).toBe(200);
    await minutes(1);
    expect(await schedule()).toBe(0);

    // One of them sells elsewhere. What was last read of Live is older than the move, so the extension can't tell
    // what to take off and holds the change.
    await h.enqueue("bound-listing", undefined, "publish", 2);
    const lower = (await next())!;
    expect(lower.operations[0]).toMatchObject({ listingId: "bound-listing", payload: { draft: { quantity: 2 } } });
    expect(await liveBasis()).toEqual({ state: "stale" });
    await hold(lower);
    // Live is read again for it now, not at the next scheduled time.
    expect(await schedule()).toBe(1);
    await minutes(1);
    expect(await next()).toBeNull();
    await readLive(3);
    // The change goes out with that read, without waiting out its hold.
    const again = (await next())!;
    expect(again.operations[0]).toMatchObject({ listingId: "bound-listing", payload: { draft: { quantity: 2 } } });
    expect(await liveBasis()).toMatchObject({ state: "fresh", totalQuantity: 3 });
    // Held once more for another reason, it asks for no further read: one follows each move.
    await hold(again);
    expect(await next()).toBeNull();
    await minutes(40);
    expect(await schedule()).toBe(0);
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/13387
  it("names what its own unconfirmed uploads left in Staged, and binds a finishing delta only over those", async () => {
    const basis = async (work: ClaimedOperationReservation, named = externalListingId) => {
      const { channelListingId } = work.operations[0]!;
      const read = await readStagedLiveBasis(h.db, {
        connectionId: target.connectionId,
        at: new Date().toISOString(),
        members: [{ channelListingId, externalListingId: named }],
      });
      const { stagedLeftovers, chaseSetsPriceAmountMinor } = read.get(channelListingId)!;
      return { stagedLeftovers, chaseSetsPriceAmountMinor };
    };
    const bind = async (work: ClaimedOperationReservation, pending: number) => {
      const bound = binding(work, live, undefined, pending);
      const { status } = await h.request("report", bound);
      return { status, runId: `tcgplayer-staged-${bound.stagedRun.batchDigest}` };
    };
    // An unconfirmed change stops the listing until Live was read again.
    const resumed = () =>
      h.db.query("UPDATE channel_outbound_lanes SET blocked_operation_id=NULL,blocked_reason=NULL,blocked_at=NULL");
    // Live holds 10 throughout, and every change asks for a quantity of its own.
    const live = 10;
    const asked = (work: ClaimedOperationReservation) => {
      const { payload } = work.operations[0]!;
      if (payload.kind !== "draft") throw new Error("missing-draft");
      return payload.draft.quantity;
    };
    const left = (work: ClaimedOperationReservation) => ({ addToQuantity: asked(work) - live, priceAmountMinor: 100 });

    const first = await claim();
    expect(await basis(first)).toEqual({ stagedLeftovers: [], chaseSetsPriceAmountMinor: null });
    expect((await bind(first, -1)).status).toBe(400);
    const staged = await bind(first, 0);
    expect(staged.status).toBe(200);
    expect((await h.request("report", settlement(first, staged.runId, "staged-applied"))).status).toBe(200);
    await resumed();

    // Proven in Staged and never moved: the row waits with exactly that change.
    const second = await claim();
    expect(asked(second)).not.toBe(asked(first));
    expect(await basis(second)).toEqual({ stagedLeftovers: [left(first)], chaseSetsPriceAmountMinor: 100 });
    // Linked to another TCGplayer listing since: that one holds nothing of Chase Sets' own.
    expect(await basis(second, tcgplayerExternalListingId("another-sku", null))).toEqual({
      stagedLeftovers: [],
      chaseSetsPriceAmountMinor: null,
    });
    expect((await bind(second, -1)).status).toBe(400);
    expect(await runs()).toHaveLength(1);
    const unproven = await bind(second, left(first).addToQuantity);
    expect(unproven.status).toBe(200);
    expect((await h.request("report", settlement(second, unproven.runId, "application-unknown"))).status).toBe(200);
    await resumed();

    // The second upload may or may not have landed on top of the first.
    const third = await claim();
    expect(await basis(third)).toEqual({
      stagedLeftovers: [left(second), left(first)],
      chaseSetsPriceAmountMinor: null,
    });
    const finished = await bind(third, left(second).addToQuantity);
    expect(finished.status).toBe(200);
    expect(
      (
        await h.db.query(
          "SELECT member_kind,basis_total_quantity,target_quantity FROM channel_sync_run_rows WHERE run_id=$1",
          [finished.runId],
        )
      ).rows,
    ).toEqual([{ member_kind: "composed", basis_total_quantity: live, target_quantity: asked(third) }]);
    expect((await h.request("report", admission(third, finished.runId))).status).toBe(200);
    expect((await h.request("report", liveSettlement(third, finished.runId, liveApplied))).status).toBe(200);
    // Proven on Live: nothing of Chase Sets' own waits any more.
    expect(await basis(third)).toEqual({ stagedLeftovers: [], chaseSetsPriceAmountMinor: 100 });
  });

  it("re-runs the Live move migration idempotently, validates its checks and swaps the open-run index", async () => {
    const migration = tcgplayerCsvSchemaMigrations.find(
      (row) => row.migrationId === "20261217_channels_connector_readback_live_move",
    );
    if (!migration) throw new Error("missing-live-move-migration");
    // Concurrent index statements run outside a transaction, as the migration runner runs them.
    for (const statement of migration.statements) await h.db.query(statement);
    expect(
      (
        await h.db.query(
          `SELECT conname,convalidated FROM pg_constraint
            WHERE conrelid='channel_sync_runs'::regclass
              AND conname IN ('channel_sync_runs_run_state_check','channel_sync_runs_upload_state_check',
                              'channel_sync_runs_staged_readback_check','channel_sync_runs_live_move_check')
            ORDER BY conname`,
        )
      ).rows,
    ).toEqual([
      { conname: "channel_sync_runs_live_move_check", convalidated: true },
      { conname: "channel_sync_runs_run_state_check", convalidated: true },
      { conname: "channel_sync_runs_staged_readback_check", convalidated: true },
      { conname: "channel_sync_runs_upload_state_check", convalidated: true },
    ]);
    // No unnamed state check survives beside the named ones.
    expect(
      (
        await h.db.query(
          `SELECT count(*)::int AS legacy FROM pg_constraint
            WHERE conrelid='channel_sync_runs'::regclass AND contype='c'
              AND pg_get_constraintdef(oid) LIKE '%stale-basis%'
              AND conname <> 'channel_sync_runs_run_state_check'`,
        )
      ).rows,
    ).toEqual([{ legacy: 0 }]);
    expect(
      (
        await h.db.query(
          `SELECT indexname FROM pg_indexes WHERE tablename='channel_sync_runs'
              AND indexname IN ('channel_sync_runs_one_open_run_per_connection_idx',
                                'channel_sync_runs_one_non_terminal_per_connection_idx')`,
        )
      ).rows,
    ).toEqual([{ indexname: "channel_sync_runs_one_open_run_per_connection_idx" }]);

    // The check is load-bearing: a connector-readback run can never be applied without a Live verdict.
    const work = await claim();
    const bound = binding(work, 0);
    expect((await h.request("report", bound)).status).toBe(200);
    const runId = `tcgplayer-staged-${bound.stagedRun.batchDigest}`;
    await expect(
      withPgTransaction(h.db, (db) =>
        db.query("UPDATE channel_sync_runs SET state='applied' WHERE run_id=$1", [runId]),
      ),
    ).rejects.toThrow();
    await expect(
      withPgTransaction(h.db, (db) =>
        db.query("UPDATE channel_sync_runs SET state='awaiting-live-verification' WHERE run_id=$1", [runId]),
      ),
    ).rejects.toThrow();
  });

  it("holds the claimed desire's link against a newer desire until the readback lock is released", async () => {
    const work = await claim();
    let finishReadback!: () => void;
    const held = new Promise<void>((resolve) => {
      finishReadback = resolve;
    });
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const transaction = withPgTransaction(h.db, async (db) => {
      await lockConnectorReadbackRunOperations(db, {
        reservationId: work.reservationId,
        connectionId: target.connectionId,
        pairingId: h.pairingId,
        at: new Date().toISOString(),
      });
      signalLocked();
      await held;
    });
    const writer = await h.db.connect();
    const newerDesire = () =>
      writer.query(
        "UPDATE channels_channel_listing_links SET external_listing_id=external_listing_id WHERE connection_id=$1",
        [target.connectionId],
      );
    try {
      await locked;
      await writer.query("SET lock_timeout='200ms'");
      await expect(newerDesire()).rejects.toMatchObject({ code: "55P03" });
      finishReadback();
      await transaction;
      expect((await newerDesire()).rowCount).toBeGreaterThan(0);
    } finally {
      finishReadback();
      await writer.query("RESET lock_timeout");
      writer.release();
    }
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
