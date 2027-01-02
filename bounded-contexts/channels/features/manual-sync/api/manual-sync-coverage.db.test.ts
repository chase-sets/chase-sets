import { expect, it, vi } from "vitest";
import { Hono } from "hono";
import { module as authModule } from "@chase-sets/auth";
import { resolveRolePermissions } from "@chase-sets/auth-context";
import { resolveActorFromSessionId } from "@chase-sets/auth/server";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import * as feedRuntime from "../../connector-feed/api/runtime";
import {
  describeDb,
  seller,
  target,
  transportContext,
  transportDatabase,
} from "../../connector-feed/tests/transport-test-support";
import type { ConnectorInbound } from "../../connector-feed/domain/transport";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";

describeDb("manual-sync-connector-coverage / manual-sync-coverage-composition", () => {
  const h = transportDatabase("manual_sync_coverage_7995");
  const live = { state: "live", reason: null };
  const dark = { state: "dark", reason: "inbound-authority-revoked" };
  async function coverage() {
    return (await h.services.manualSync.readPanel(target))?.inboundCoverage;
  }
  async function assertLive() {
    expect(await coverage()).toEqual(live);
  }

  it("all real panel builders share authority while connector-claimed runs retain no manual actions", async () => {
    await h.enqueue("1001");
    await h.linkTcgplayerRow("1001", "product:1001");
    const at = new Date().toISOString();
    const staged = await h.services.tcgplayerCsv.ingestTcgplayerExportSnapshot({
      snapshotId: "snapshot_coverage_7995",
      connectionId: target.connectionId,
      surface: "staged",
      csv: "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1001,0,0,1.00",
      limits: { maxRecords: 1 },
      ingestedAt: at,
      capturedAt: at,
      capturedAtSource: "operator-declared",
    });
    expect(staged.kind).toBe("parsed");
    const composed = await h.services.manualSync.compose(target, transportContext);
    expect(composed.inboundCoverage).toEqual(live);
    expect(composed.actions).toEqual(["download"]);
    const run = composed.run!;
    const input = { ...target, runId: run.runId, expectedRevision: run.revision };
    expect((await h.services.manualSync.retryClamp(input, transportContext)).inboundCoverage).toEqual(live);
    await h.revokeAuthGrant();
    expect((await h.services.manualSync.retryClamp(input, transportContext)).inboundCoverage).toEqual(dark);
    await h.pair();
    await assertLive();
    const claimed = await h.services.manualSync.claimAndDownload(input, transportContext);
    await h.services.manualSync.release({ ...input, expectedRevision: claimed.run.revision }, transportContext);
    const connector = await h.services.tcgplayerCsv.composeTcgplayerSyncRun(
      {
        runId: "run_coverage_connector",
        connectionId: target.connectionId,
        claimant: { claimantKind: "connector", claimantId: (await h.services.connectorFeed.detail(target)).pairingId! },
        leaseMs: 1_800_000,
        manualClaimLeasePolicySnapshot: null,
        resolvedPolicy: { maxRowsPerBatch: 100 },
        composedAt: at,
      },
      transportContext,
    );
    expect(connector).not.toBeNull();
    const panel = await h.services.manualSync.readPanel(target);
    expect(panel?.inboundCoverage).toEqual(live);
    expect(panel?.actions).toEqual([]);
  });

  it.each([
    { name: "no newer snapshot", uploadAttemptedAt: "2026-10-07T12:05:00.000Z", ingests: [], candidate: null },
    {
      name: "only a basis-equal snapshot ingested after the upload attempt",
      uploadAttemptedAt: "2026-10-07T11:00:00.000Z",
      ingests: [],
      candidate: null,
    },
    {
      name: "only a newer snapshot ingested before the upload attempt",
      uploadAttemptedAt: "2026-10-07T12:05:00.000Z",
      ingests: ["2026-10-07T12:04:59.999Z"],
      candidate: null,
    },
    {
      name: "a newer snapshot ingested exactly at the upload attempt",
      uploadAttemptedAt: "2026-10-07T12:05:00.000Z",
      ingests: ["2026-10-07T12:05:00.000Z"],
      candidate: 2,
    },
    {
      name: "the newest of several qualifying snapshots",
      uploadAttemptedAt: "2026-10-07T12:05:00.000Z",
      ingests: ["2026-10-07T12:04:00.000Z", "2026-10-07T12:06:00.000Z", "2026-10-07T12:07:00.000Z"],
      candidate: 4,
    },
  ])("verify-candidate-selection: $name", async ({ uploadAttemptedAt, ingests, candidate }) => {
    await h.enqueue("1001");
    await h.linkTcgplayerRow("1001", "product:1001");
    const stagedCsv = "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1001,0,0,1.00";
    const ingest = async (at: string) => {
      vi.setSystemTime(new Date(at));
      const receipt = await h.services.manualSync.ingest({
        ...target,
        surface: "staged",
        fileName: "staged.csv",
        bytes: new TextEncoder().encode(stagedCsv),
        capturedAt: at,
        capturedAtSource: "operator-declared",
      });
      if (receipt.outcome.kind !== "ingested") throw new Error(`staged ingest refused: ${receipt.outcome.reason}`);
      return receipt.outcome;
    };
    const basis = await ingest("2026-10-07T12:00:00.000Z");
    const composed = (await h.services.manualSync.compose(target, transportContext)).run!;
    expect(composed.basisSnapshotGeneration).toBe(basis.snapshotGeneration);
    const fence = { ...target, runId: composed.runId };
    const claimed = await h.services.manualSync.claimAndDownload(
      { ...fence, expectedRevision: composed.revision },
      transportContext,
    );
    const awaiting = await h.services.manualSync.recordUploadAttempt(
      { ...fence, expectedRevision: claimed.run.revision, uploadAttemptedAt, fileName: claimed.fileName },
      transportContext,
    );
    expect(awaiting.state).toBe("awaiting-verification");
    const newer: { at: string; snapshotId: string; snapshotGeneration: number }[] = [];
    for (const at of ingests) newer.push({ at, ...(await ingest(at)) });

    const panel = await h.services.manualSync.readPanel(target);
    expect(panel?.actions).toEqual(["ingest-staged", "verify"]);
    const expected = newer.find((snapshot) => snapshot.snapshotGeneration === candidate);
    expect(panel?.verificationCandidate).toEqual(
      expected
        ? {
            snapshotId: expected.snapshotId,
            snapshotGeneration: expected.snapshotGeneration,
            parsedRowCount: 1,
            capturedAt: expected.at,
            ingestedAt: expected.at,
          }
        : null,
    );
    if (!panel?.verificationCandidate) return;
    const verified = await h.services.manualSync.verify(
      {
        ...fence,
        expectedRevision: awaiting.revision,
        verificationSnapshotId: panel.verificationCandidate.snapshotId,
        importSummary: {
          fileName: claimed.fileName,
          dateImportedText: "10/7/2026 12:08 PM",
          numberOfProducts: 1,
          recordedAt: "2026-10-07T12:08:00.000Z",
        },
      },
      transportContext,
    );
    expect(verified.verificationSnapshotId).toBe(panel.verificationCandidate.snapshotId);
    expect(["applied", "application-unknown"]).toContain(verified.state);
    await expect(h.services.manualSync.readPanel(target)).resolves.toMatchObject({
      actions: ["ingest-live", "ingest-staged", "compose"],
      verificationCandidate: null,
    });
    await expect(h.services.manualSync.compose(target, transportContext)).rejects.toMatchObject({
      code: "staged-basis-stale",
    });
  });

  it.each([
    { name: "TCGplayer already has it", linked: true, memberKind: "already-satisfied" },
    { name: "it was left out", linked: false, memberKind: "refused" },
  ])("ends a sync whose only change has no row, pausing nothing, when $name", async ({ linked, memberKind }) => {
    await h.enqueue("1001");
    if (linked) await h.linkTcgplayerRow("1001", "product:1001");
    await h.revokeAuthGrant();
    const { manualSync, tcgplayerCsv } = h.services;
    const receipt = await manualSync.ingest({
      ...target,
      surface: "staged",
      fileName: "staged.csv",
      bytes: new TextEncoder().encode(
        "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1001,1,0,1.00\n1002,0,0,1.00",
      ),
      capturedAt: new Date().toISOString(),
      capturedAtSource: "operator-declared",
    });
    expect(receipt.outcome.kind).toBe("ingested");
    const panel = await manualSync.compose(target, transportContext);
    expect(panel).toMatchObject({
      inboundCoverage: dark,
      run: { state: "abandoned", members: [{ memberKind }] },
      actions: ["ingest-live", "ingest-staged", "compose"],
      listingsPaused: false,
      composedListingCount: 0,
    });
    const paused = await h.db.query("SELECT 1 FROM channels_manual_sync_clamp_status");
    expect(paused.rows).toEqual([]);
    await expect(
      manualSync.claimAndDownload(
        { ...target, runId: panel.run!.runId, expectedRevision: panel.run!.revision },
        transportContext,
      ),
    ).rejects.toMatchObject({ code: "invalid-action" });

    // The next one can be prepared at once, from the same export.
    await h.enqueue("1002");
    await h.linkTcgplayerRow("1002", "product:1002");
    const next = (await manualSync.compose(target, transportContext)).run!;
    expect(next).toMatchObject({ state: "composed", members: [{ listingId: "1002", memberKind: "composed" }] });
    await expect(
      tcgplayerCsv.endRunWithNothingToSend({ runId: next.runId, expectedRevision: next.revision }, transportContext),
    ).rejects.toMatchObject({ code: "illegal-transition" });
  });

  it("puts an ended run's listings back only once a paired extension has checked in", async () => {
    await h.enqueue("1001");
    await h.linkTcgplayerRow("1001", "product:1001");
    const ingest = async (at: string) => {
      vi.setSystemTime(new Date(at));
      const receipt = await h.services.manualSync.ingest({
        ...target,
        surface: "staged",
        fileName: "staged.csv",
        bytes: new TextEncoder().encode(
          "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price\n1001,0,0,1.00",
        ),
        capturedAt: at,
        capturedAtSource: "operator-declared",
      });
      if (receipt.outcome.kind !== "ingested") throw new Error(`staged ingest refused: ${receipt.outcome.reason}`);
      return receipt.outcome.snapshotId;
    };
    const { manualSync } = h.services;
    const context = () => transportContext;
    const held = async () =>
      (await h.db.query<{ state: string }>("SELECT state FROM channels_manual_sync_clamp_status")).rows;
    await ingest("2026-10-07T12:00:00.000Z");
    const run = (await manualSync.compose(target, transportContext)).run!;
    const fence = { ...target, runId: run.runId };
    await h.revokeAuthGrant();
    const claimed = await manualSync.claimAndDownload({ ...fence, expectedRevision: run.revision }, transportContext);
    const awaiting = await manualSync.recordUploadAttempt(
      {
        ...fence,
        expectedRevision: claimed.run.revision,
        uploadAttemptedAt: "2026-10-07T12:05:00.000Z",
        fileName: claimed.fileName,
      },
      transportContext,
    );
    expect(await held()).toEqual([{ state: "engaged" }]);
    expect(await manualSync.readPanel(target)).toMatchObject({ listingsPaused: false });
    await manualSync.verify(
      {
        ...fence,
        expectedRevision: awaiting.revision,
        verificationSnapshotId: await ingest("2026-10-07T12:06:00.000Z"),
        importSummary: {
          fileName: claimed.fileName,
          dateImportedText: "10/7/2026 12:06 PM",
          numberOfProducts: 1,
          recordedAt: "2026-10-07T12:06:00.000Z",
        },
      },
      transportContext,
    );
    expect(await manualSync.readPanel(target)).toMatchObject({ inboundCoverage: dark, listingsPaused: true });
    expect(await manualSync.resumeEndedRuns(context)).toBe(0);

    const { token } = await h.pair();
    expect(await manualSync.resumeEndedRuns(context)).toBe(0);
    expect((await h.request("claim", {}, { token })).status).toBe(200);
    vi.setSystemTime(new Date("2026-10-07T12:07:00.000Z"));
    expect(await manualSync.resumeEndedRuns(context)).toBe(0);
    expect((await h.request("claim", {}, { token })).status).toBe(200);
    expect(await manualSync.resumeEndedRuns(context)).toBe(1);
    expect(await held()).toEqual([{ state: "released" }]);
    expect(await manualSync.readPanel(target)).toMatchObject({ listingsPaused: false });
    expect(await manualSync.resumeEndedRuns(context)).toBe(0);
  });

  it.each([false, true])(
    "real composed authority survives membership loss and admits both write-only kinds with pause=%s",
    async (paused) => {
      if (paused) await h.pause();
      await assertLive();
      expect((await h.services.connectorFeed.detail(target)).lastSeenAt).toBeNull();
      await h.membership(false);
      await assertLive();
      const panel = await h.services.manualSync.readPanel(target);
      expect(panel?.actions).toEqual(paused ? [] : ["ingest-live", "ingest-staged", "compose"]);
      for (const inbound of inboundKinds()) {
        const first = await h.request("ingest", inbound);
        const duplicate = await h.request("ingest", inbound);
        expect([first.status, duplicate.status]).toEqual([202, 202]);
        expect(await first.text()).toBe("{}");
        expect(await duplicate.text()).toBe("{}");
        expect([...first.headers]).toEqual([...duplicate.headers]);
        const rows = await h.db.query<{ payload: unknown }>(
          `SELECT p.payload FROM channel_connector_inbound_events e
         JOIN channel_connector_inbound_payloads p USING (provider_event_id)
         WHERE e.connection_id=$1 AND e.event_kind=$2 AND e.provider_object_reference=$3`,
          [target.connectionId, inbound.inboundKind, inbound.externalReference],
        );
        expect(rows.rows).toEqual([{ payload: inbound.payload }]);
      }
      h.restart();
      await assertLive();
      expect((await h.request("claim")).status).toBe(403);
      expect((await h.request("report", { reservationId: "absent", outcomes: [] })).status).toBe(403);
      expect((await h.services.connectorFeed.detail(target)).lastSeenAt).toBeNull();
    },
  );

  it.each(["unpair", "revoke", "expire", "disconnect"] as const)(
    "maps %s to dark, never reuses stale pairing truth",
    async (removal) => {
      await assertLive();
      const before = await h.services.connectorFeed.detail(target);
      if (removal === "unpair")
        await h.services.connectorFeed.unpair(target, before.pairingId!, before.revision!, seller);
      if (removal === "revoke") await h.revokeAuthGrant();
      if (removal === "expire") vi.setSystemTime(new Date("2100-01-01T00:00:00.000Z"));
      if (removal === "disconnect") {
        await h.services.connections.disconnectChannelConnection(target, transportContext);
        await h.projectConnection();
      }
      expect(await coverage()).toEqual(dark);
      expect((await h.request("ingest", inboundKinds()[0])).status).not.toBe(202);
      if (removal !== "disconnect") {
        const replacement = await h.pair();
        expect(replacement.pairingId).not.toBe(before.pairingId);
        await assertLive();
        await expect(
          h.services.connectorFeed.unpair(target, before.pairingId!, before.revision!, seller),
        ).rejects.toMatchObject({ code: "conflict" });
        await assertLive();
      }
    },
  );

  it("keeps pending, unpaired and expired pairing codes dark without heartbeat authority", async () => {
    const other = { ...target, connectionId: "connection_pending_7995" };
    await h.services.connections.connectChannel(
      { ...other, providerKey: "tcgplayer" },
      { deploymentEnvironment: "test" },
      transportContext,
    );
    await h.projectConnection(other.connectionId);
    expect((await h.services.manualSync.readPanel(other))?.inboundCoverage).toEqual({
      state: "dark",
      reason: "no-inbound-authority",
    });
    const unpaired = await h.connection("connection_unpaired_7995");
    expect((await h.services.manualSync.readPanel(unpaired))?.inboundCoverage).toEqual({
      state: "dark",
      reason: "no-inbound-authority",
    });
    await h.services.connectorFeed.createPairingCode(unpaired, seller);
    expect((await h.services.manualSync.readPanel(unpaired))?.inboundCoverage).toEqual({
      state: "dark",
      reason: "no-inbound-authority",
    });
    vi.setSystemTime(new Date(Date.now() + 11 * 60_000));
    expect((await h.services.manualSync.readPanel(unpaired))?.inboundCoverage).toEqual(dark);
  });

  it("negative control: omitting the live source at the actual index.ts composition boundary fails the same live assertion", async () => {
    await assertLive();
    const create = feedRuntime.createConnectorFeedRuntime;
    const omitted = vi.spyOn(feedRuntime, "createConnectorFeedRuntime").mockImplementation((dependencies) => {
      const actual = create(dependencies);
      return {
        ...actual,
        readAuthority: async (input) => ({ ...(await actual.readAuthority(input)), inbound: "absent", grant: null }),
      };
    });
    try {
      h.restart();
      await expect(assertLive()).rejects.toThrow();
    } finally {
      omitted.mockRestore();
      h.restart();
    }
    await assertLive();
  });

  it("seller API authorization is independent of the grantor, with equal foreign/missing refusals and no connector read", async () => {
    const auth = authModule.createServices(h.authDb, {});
    const remainingRole = "viewer";
    await h.authDb.query(
      `INSERT INTO auth_identity_user_memberships
      (membership_id,user_id,account_id,role_key,role_permissions,status)
      VALUES ('membership_remaining','usr_remaining',$1,$2,$3,'active')`,
      [target.accountId, remainingRole, JSON.stringify(resolveRolePermissions(remainingRole))],
    );
    for (const userId of [seller.userId, "usr_remaining"]) {
      await auth.sessions.commandHandler({
        streamId: `auth.session-ses_${userId}`,
        command: {
          type: "StartSession",
          sessionId: `ses_${userId}`,
          userId: userId as never,
          accountId: target.accountId,
          availableAccountIds: [target.accountId],
          authenticationMethod: "passkey",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        context: transportContext,
      });
    }
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      const actor = await resolveActorFromSessionId(auth, c.req.header("x-synthetic-session") ?? "absent");
      if (actor) {
        c.set("actor", actor);
        c.set("context", transportContext);
      }
      await next();
    });
    app.route("/", buildChannelsApi(h.services));
    const request = (userId: string, connectionId = target.connectionId, query = "") =>
      app.request(`/connections/${connectionId}/manual-sync${query}`, {
        headers: { "x-synthetic-session": `ses_${userId}` },
      });
    expect((await request(seller.userId)).status).toBe(200);
    await h.membership(false);
    expect((await request(seller.userId)).status).toBe(401);
    const remaining = await request("usr_remaining");
    expect(remaining.status).toBe(200);
    expect(await remaining.json()).toMatchObject({ inboundCoverage: live });
    await h.connection("connection_foreign_7995", "acc_foreign");
    const missing = await request("usr_remaining", "missing");
    const foreign = await request("usr_remaining", "connection_foreign_7995", "?accountId=acc_foreign&inbound=live");
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(await missing.text()).toBe(await foreign.text());
    const connector = await app.request(`/connections/${target.connectionId}/manual-sync`, {
      headers: { authorization: `Bearer ${h.token}` },
    });
    expect(connector.status).toBe(401);
    await assertLive();
  });
});

function inboundKinds(): ConnectorInbound[] {
  const values: Record<string, string> = {
    "TCGplayer Id": "123",
    "Total Quantity": "2",
    "Add to Quantity": "0",
    "TCG Marketplace Price": "1.00",
    Condition: "Near Mint",
  };
  const csv =
    tcgplayerLiveExportHeader.join(",") + "\n" + tcgplayerLiveExportHeader.map((key) => values[key] ?? "").join(",");
  const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: 1 });
  if (parsed.kind !== "parsed") throw new Error("invalid-synthetic-export");
  return [
    {
      inboundKind: "order",
      externalReference: "order.v1:7995",
      payload: { version: 1, records: [{ opaque: "  preserved  ", nested: [1, null, true] }] },
    },
    {
      inboundKind: "export",
      externalReference: "export.v1:7995",
      payload: {
        parsed: { ...parsed, surface: "live" },
        fileSha256: "a".repeat(64),
        capturedAt: new Date().toISOString(),
      },
    },
  ];
}
