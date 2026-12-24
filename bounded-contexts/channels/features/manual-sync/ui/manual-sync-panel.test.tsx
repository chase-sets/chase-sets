import { renderToStaticMarkup } from "react-dom/server";
// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, type ActionFunctionArgs } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ChannelSyncRun, ChannelSyncRunState } from "../../tcgplayer-csv/domain/contracts";
import { resolveManualSyncActions, type ManualSyncPanel } from "../domain/contracts";
import { ManualSyncPanelView } from "./manual-sync-panel";

describe("channels-manual-sync-design-system", () => {
  it("manual sync busies only the submitted form and suppresses a second submit", async () => {
    let release!: () => void;
    const pending = new Promise<null>((resolve) => {
      release = () => resolve(null);
    });
    const action = vi.fn(async (_args: ActionFunctionArgs) => pending);
    const router = createMemoryRouter(
      [
        {
          path: "/",
          action,
          Component: () => <ManualSyncPanelView panel={{ ...panel(null), actions: ["compose"] }} />,
        },
      ],
      { initialEntries: ["/"] },
    );
    render(<RouterProvider router={router} />);
    const button = screen.getByRole("button", { name: "Prepare the file" });
    fireEvent.submit(button.closest("form")!);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(button.closest("form")?.getAttribute("aria-busy")).toBe("true");
    expect(button.matches(":disabled")).toBe(false);
    fireEvent.submit(button.closest("form")!);
    expect(action).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(router.state.navigation.state).toBe("idle"));
    router.dispose();
  });

  it("replaces the dark banner with live coverage without clearing clamp recovery", () => {
    const current = panel("composed");
    const markup = markupOf({
      ...current,
      inboundCoverage: { state: "live", reason: null },
      attentionReason: "recovery",
      actions: ["retry-clamp"],
    });
    expect(markup).toContain("The Chase Sets extension is connected");
    expect(markup).not.toContain("see your TCGplayer sales");
    expect(markup).toContain("We couldn&#x27;t pause every listing in this file");
    expect(markup).toContain("Finish pausing listings");
    expect(markup).not.toContain("Pause listings and download the file");
  });

  it.each([
    ["no-inbound-authority", "No Chase Sets extension is connected."],
    ["inbound-authority-revoked", "The Chase Sets extension is no longer connected."],
    ["provider-has-no-inbound", "send its sales to Chase Sets."],
    ["inbound-authority-failing", "The connection to your Chase Sets extension"],
  ] as const)("renders the closed dark reason %s", (reason, description) => {
    const markup = markupOf({ ...panel(null), inboundCoverage: { state: "dark", reason } });
    expect(markup).toContain(description);
    expect(markup).not.toContain("The Chase Sets extension is connected");
  });

  const noRunLabels = ["Prepare the file", "Send Live export", "Send Staged export"];
  const runLabels = [
    "Pause listings and download the file",
    "Finish pausing listings",
    "I uploaded the file",
    "I cancelled the upload at TCGplayer",
    "I didn&#x27;t upload it",
    "Check the update",
  ];

  it.each([
    [null, noRunLabels],
    ["composed", ["Pause listings and download the file"]],
    ["claimed", ["I uploaded the file", "I cancelled the upload at TCGplayer", "I didn&#x27;t upload it"]],
    ["awaiting-verification", ["Send Staged export", "Check the update"]],
    ["applied", noRunLabels],
    ["validation-rejected", noRunLabels],
    ["application-unknown", noRunLabels],
    ["superseded", noRunLabels],
    ["stale-basis", noRunLabels],
    ["abandoned", noRunLabels],
  ] as const)("renders the registered %s state without orphan actions", (state, labels) => {
    const current = panel(state);
    const markup = markupOf(
      state === "awaiting-verification" ? { ...current, verificationCandidate: candidate() } : current,
    );
    expect(markup).toContain('data-testid="manual-sync-panel"');
    expect(markup).toContain("see your TCGplayer sales");
    for (const label of labels) expect(markup).toContain(label);
    for (const label of runLabels.filter((label) => !(labels as readonly string[]).includes(label))) {
      expect(markup).not.toContain(label);
    }
    if (state === "claimed") expect(markup).toContain("30m 0s");
  });

  it.each(["composed", "claimed", "awaiting-verification"] as const)(
    "manual-sync-lease-facts: the active %s run shows the verbatim lease expiry beside its countdown",
    (state) => {
      const current = panel(state);
      const uploaded = state === "awaiting-verification";
      const markup = markupOf({
        ...current,
        run: { ...current.run!, uploadAttemptedAt: uploaded ? "2026-09-10T12:05:07.123Z" : null },
      });
      expect(leaseFacts(markup)).toEqual(
        uploaded
          ? [
              ["Finish by", "2026-09-10T12:30:00Z"],
              ["Uploaded", "2026-09-10T12:05:07.123Z"],
            ]
          : [["Finish by", "2026-09-10T12:30:00Z"]],
      );
      expect(markup).toContain("Time left");
      expect(markup).toContain("30m 0s");
    },
  );

  it.each(["applied", "validation-rejected", "application-unknown", "superseded", "stale-basis", "abandoned"] as const)(
    "manual-sync-lease-facts: the terminal %s run shows its lease facts and no countdown",
    (state) => {
      const current = panel(state);
      const uploaded = state === "applied" || state === "application-unknown";
      const markup = markupOf({
        ...current,
        run: { ...current.run!, uploadAttemptedAt: uploaded ? "2026-09-10T12:05:07.123Z" : null },
      });
      expect(leaseFacts(markup)).toEqual(
        uploaded
          ? [
              ["Finish by", "2026-09-10T12:30:00Z"],
              ["Uploaded", "2026-09-10T12:05:07.123Z"],
            ]
          : [["Finish by", "2026-09-10T12:30:00Z"]],
      );
      expect(markup).not.toContain("Time left");
      expect(markup).not.toContain("30m 0s");
    },
  );

  it("manual-sync-lease-facts: no run shows Not started and no lease facts", () => {
    const markup = markupOf(panel(null));
    expect(markup).toContain("Not started");
    expect(leaseFacts(markup)).toEqual([]);
  });

  it("manual-sync-verify-bound-snapshot: binds the read-model snapshot in a hidden field with no typed ID", () => {
    const markup = markupOf({ ...panel("awaiting-verification"), verificationCandidate: candidate() });
    const fields = [...markup.matchAll(/<input[^>]*name="verificationSnapshotId"[^>]*>/g)].map((match) => match[0]);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toContain('type="hidden"');
    expect(fields[0]).toContain('value="cis_candidate_7"');
    expect(markup).not.toContain("Verification snapshot ID");
    expect(verifyFacts(markup)).toEqual([
      ["Received", "2026-09-10T12:06:00.000Z"],
      ["Rows", "42"],
    ]);
    expect(markup).toContain("Check the update");
  });

  it("manual-sync-verify-bound-snapshot: without a candidate shows guidance and no Verify submit", () => {
    const markup = markupOf(panel("awaiting-verification"));
    expect(markup).toContain("Send a Staged export to confirm the upload");
    expect(markup).not.toContain('name="verificationSnapshotId"');
    expect(markup).not.toContain("Check the update");
    expect(markup).not.toContain('value="verify"');
    expect(markup).toContain("Send Staged export");
  });

  it("renders clamp recovery as a distinct safe action and suppresses ordinary readiness", () => {
    const ready = panel("composed");
    const recovery: ManualSyncPanel = {
      ...ready,
      attentionReason: "recovery",
      actions: resolveManualSyncActions(ready.run, "recovery"),
    };

    const readyMarkup = markupOf(ready);
    const recoveryMarkup = markupOf(recovery);

    expect(readyMarkup).toContain("Ready to download");
    expect(readyMarkup).toContain("Pause listings and download the file");
    expect(readyMarkup).toContain('action="/account/channels/connection-tcg/manual-sync/download"');
    expect(readyMarkup).not.toContain('data-testid="manual-sync-recovery"');
    expect(recoveryMarkup).toContain('data-testid="manual-sync-recovery"');
    expect(recoveryMarkup).toContain("We couldn&#x27;t pause every listing in this file");
    expect(recoveryMarkup).toContain("Finish pausing listings");
    expect(recoveryMarkup).not.toContain("Ready to download");
    expect(recoveryMarkup).not.toContain("Pause listings and download the file");
  });
});

function markupOf(value: ManualSyncPanel) {
  const router = createMemoryRouter([{ path: "/", Component: () => <ManualSyncPanelView panel={value} /> }]);
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

function panel(state: ChannelSyncRunState | null): ManualSyncPanel {
  const value = state ? run(state) : null;
  return {
    connection: {
      connectionId: "connection-tcg",
      providerKey: "tcgplayer",
      environment: "production",
      status: "active",
      createdAt: "2026-09-10T11:00:00.000Z",
      allowedActions: ["pause", "disconnect"],
      storageLocationIds: ["location-tcg"],
    },
    inboundCoverage: { state: "dark", reason: "no-inbound-authority" },
    run: value,
    actions: resolveManualSyncActions(value),
    listingsPaused: false,
    leaseCountdownMs: value ? 1_800_000 : null,
    requestedListingCount: value ? 1 : 0,
    composedListingCount: value ? 1 : 0,
    attentionReason: state === "application-unknown" ? "unknown" : state === "composed" ? "ready" : null,
    verificationCandidate: null,
    stagedStatus: null,
  };
}

function candidate() {
  return {
    snapshotId: "cis_candidate_7",
    snapshotGeneration: 7,
    parsedRowCount: 42,
    capturedAt: "2026-09-10T12:06:00.000Z",
    ingestedAt: "2026-09-10T12:06:30.000Z",
  };
}

function leaseFacts(markup: string) {
  return definitionPairs(markup, "manual-sync-lease-facts");
}

function verifyFacts(markup: string) {
  return definitionPairs(markup, "manual-sync-verify-snapshot");
}

function definitionPairs(markup: string, testId: string): string[][] {
  const list = new RegExp(`<dl[^>]*data-testid="${testId}"[^>]*>(.*?)</dl>`).exec(markup)?.[1];
  if (!list) return [];
  return [...list.matchAll(/<dt[^>]*>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map((match) => [match[1]!, match[2]!]);
}

function run(state: ChannelSyncRunState): ChannelSyncRun {
  return {
    runId: "run-manual",
    revision: 2,
    sequence: 1,
    connectionId: "connection-tcg",
    providerKey: "tcgplayer",
    reservationId: "reservation-manual",
    claimant: { claimantKind: "manual", claimantId: "seller" },
    leaseExpiresAt: "2026-09-10T12:30:00Z",
    manualClaimLeasePolicySnapshot: null,
    state,
    basisSnapshotId: "snapshot-basis",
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
    members: [],
  };
}
