import { afterEach, describe, expect, it, vi } from "vitest";
import * as validation from "../../outbound-sync/domain/validation";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import { payloadDigest } from "../../outbound-sync/api/payload-digest";
import { deriveLiveExportId } from "../../outbound-sync/api/live-export-payload";
import {
  assertClaimedLiveExportOutcome,
  type ClaimedLiveExportOutcome,
} from "../../outbound-sync/domain/live-export-codec";
import type * as contracts from "../../outbound-sync/domain/contracts";
import {
  assertTotalResult,
  browserPayloadDigest,
  parseExecutorResult,
  parseOperationClaim,
  type OperationAttempt,
} from "../domain/operation-protocol";
import { coordinatorFixture } from "./coordinator-test-support";
import { liveExportFixture } from "./live-export-test-support";

afterEach(() => vi.restoreAllMocks());

function substitutedExport(member: OperationAttempt): ClaimedLiveExportOutcome {
  const outcome: ClaimedLiveExportOutcome = {
    operationKind: "tcgplayer-live-export",
    operationId: member.operationId,
    attemptId: member.attemptId,
    claimGeneration: member.claimGeneration,
    payloadDigest: member.payloadDigest,
    exportId: deriveLiveExportId(member.connectionId, 1),
    outcome: { kind: "abandoned", reason: "claimant-cancelled" },
  };
  assertClaimedLiveExportOutcome(outcome);
  return outcome;
}
function substitutedListing(member: OperationAttempt): contracts.ClaimedOperationOutcome {
  const outcome: contracts.ClaimedOperationOutcome = {
    operationId: member.operationId,
    attemptId: member.attemptId,
    claimGeneration: member.claimGeneration,
    desiredStateSequence: 1,
    outcome: { kind: "abandoned", reason: "claimant-cancelled" },
  };
  validation.assertClaimedOperationOutcome(outcome);
  return outcome;
}
async function exportFixture() {
  const f = await liveExportFixture();
  f.platform.claims.push(await f.claim());
  return f;
}

describe("connector-operation-protocol-schema", () => {
  it.each(["listing", "live-export"] as const)(
    "rejects another kind's valid result substituted for a %s member with matching identity",
    async (kind) => {
      const f = kind === "listing" ? await coordinatorFixture() : await exportFixture();
      expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
      const state = await f.journal.read(f.input.connectionId);
      const member = state.members[0];
      expect(() => assertTotalResult(member.receipt!, [member])).not.toThrow();
      const result = { outcomes: [kind === "listing" ? substitutedExport(member) : substitutedListing(member)] };
      // The outcome is valid wire grammar; only the member-bound total result refuses the substitution.
      expect(() => parseExecutorResult(result)).not.toThrow();
      expect(() => assertTotalResult(result, [member])).toThrow();
      await expect(
        f.journal.change(f.input.connectionId, state, {
          ...state,
          members: [{ ...member, revision: member.revision + 1, receipt: result }],
        }),
      ).rejects.toThrow();
      await expect(
        f.journal.change(f.input.connectionId, state, {
          ...state,
          reservations: state.reservations.map((reservation) => ({
            ...reservation,
            revision: reservation.revision + 1,
            reportEnvelope: { reservationId: reservation.reservationId, ...result },
          })),
        }),
      ).rejects.toThrow();
      expect(await f.journal.read(f.input.connectionId)).toEqual(state);
    },
  );
  it("retains the listing-only 16 KiB wire ceiling independently of stricter field bounds", () => {
    // Isolate the transport ceiling; real schema validation has its own smaller scalar limits.
    const validator = vi.spyOn(validation, "assertClaimedOperationOutcome").mockImplementation(() => {});
    try {
      const outcome = {
        operationId: "synthetic",
        attemptId: "synthetic",
        claimGeneration: 1,
        desiredStateSequence: 1,
        outcome: { kind: "applied", result: { kind: "succeeded", externalListingId: "" } },
      };
      outcome.outcome.result.externalListingId = "x".repeat(
        16384 - new TextEncoder().encode(canonicalJson(outcome)).length,
      );
      expect(parseExecutorResult({ outcomes: [outcome] }).outcomes).toEqual([outcome]);
      outcome.outcome.result.externalListingId += "x";
      expect(() => parseExecutorResult({ outcomes: [outcome] })).toThrow("protocol-violation");
    } finally {
      validator.mockRestore();
    }
  });
  it("preserves every landed identity and the server canonical digest", async () => {
    const f = await coordinatorFixture();
    expect(await parseOperationClaim(f.claim, f.input.connectionId)).toEqual(f.claim);
    expect(await browserPayloadDigest(f.claim.operations[0].payload)).toBe(
      payloadDigest(f.claim.operations[0].payload),
    );
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
  it.each(["nested-unknown", "wrong-arm", "digest", "kind", "identity", "date-only"])(
    "refuses a whole %s claim before journal, executor or report effects",
    async (fault) => {
      const f = await coordinatorFixture();
      const operation = structuredClone(f.claim.operations[0]) as Record<string, unknown>;
      if (fault === "nested-unknown") {
        const payload = structuredClone(f.claim.operations[0].payload);
        if (payload.kind === "draft") Object.assign(payload.draft.price, { extra: true });
        operation.payload = payload;
        operation.payloadDigest = payloadDigest(payload);
      } else if (fault === "wrong-arm") operation.operationKind = "delist";
      else if (fault === "digest") operation.payloadDigest = "0".repeat(64);
      else if (fault === "kind") operation.operationKind = "unlanded-kind";
      else if (fault === "identity") operation.connectionId = "foreign-connection";
      else operation.enqueuedAt = "2026-10-09";
      f.claims[0] = { ...f.claim, operations: [{ ...f.claim.operations[0], operationId: "valid-sibling" }, operation] };
      expect(await f.coordinator().coordinate(f.input)).toEqual({ outcome: "protocol-violation" });
      expect(await f.journal.read(f.input.connectionId)).toEqual({ members: [], reservations: [] });
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.dispatchOnce).not.toHaveBeenCalled();
      expect(f.reports).toEqual([]);
    },
  );
  it.each(["context", "tenantId", "audit", "extra"])(
    "refuses client %s authority rather than stripping it",
    async (key) => {
      const f = await coordinatorFixture("reservation");
      expect(() =>
        parseExecutorResult({
          outcomes: [
            {
              operationId: "op",
              attemptId: "attempt",
              claimGeneration: 1,
              desiredStateSequence: 1,
              outcome: { kind: "outcome-unknown" },
            },
          ],
          runSettlement: { ...f.settlement, [key]: null },
        }),
      ).toThrow();
    },
  );
});
