import { describe, expect, it } from "vitest";
import { browserPayloadDigest } from "../domain/operation-protocol";
import { pullFixture } from "./connector-order-pull-test-support";

describe("abandoned order-pull membership", () => {
  it.each(["removed", "accepted", "stale", "same-attempt", "digest", "schedule", "other-work", "dispatched"] as const)(
    "admits only a validated membership refresh after a proven non-dispatch: %s",
    async (scenario) => {
      const f = await pullFixture();
      const references = ["SYNTHETIC-ORDER-1"];
      const work = {
        chunkId: 1,
        references,
        postedReferences: references,
        acceptedReferences: scenario === "accepted" ? [] : references,
      };
      const original = { ...f.payload, work };
      const operation = {
        ...f.claim.operations[0],
        payload: original,
        payloadDigest: await browserPayloadDigest(original),
      };
      f.claims[0] = { ...f.claim, operations: [operation] };
      f.dispatch.mockImplementation(async (_unit, _signal, pull) => pull!.result("completeness-unproven"));
      if (scenario !== "dispatched") f.ports.executors = [];
      const initial = await f.coordinator().coordinate(f.input);
      expect(initial.outcome).toBe(scenario === "dispatched" ? "ok" : "unsupported-operation");
      const before = await f.journal.read(f.input.connectionId);
      expect(before.members[0].state).toBe("acked");
      expect(f.dispatch).toHaveBeenCalledTimes(scenario === "dispatched" ? 1 : 0);
      f.ports.executors = [f.executor];
      const payload = {
        ...original,
        work: {
          ...work,
          acceptedReferences: scenario === "accepted" ? references : [],
          ...(scenario === "other-work" ? { chunkId: 2 } : {}),
        },
      };
      f.claims.push({
        ...f.claim,
        reservationId: "refreshed-reservation",
        operations: [
          {
            ...operation,
            payload,
            payloadDigest: scenario === "digest" ? operation.payloadDigest : await browserPayloadDigest(payload),
            claimGeneration: scenario === "stale" ? 1 : 2,
            attemptId: scenario === "same-attempt" ? operation.attemptId : "new-attempt",
            scheduleGeneration: scenario === "schedule" ? 2 : 1,
          },
        ],
      });
      const result = await f.coordinator().coordinate(f.input);
      if (scenario === "removed" || scenario === "accepted") {
        expect(result.outcome).toBe("ok");
        expect(f.dispatch).toHaveBeenCalledOnce();
        expect(f.dispatch.mock.calls[0][0].members[0]).toMatchObject({ attemptId: "new-attempt", payload });
      } else {
        expect(result.outcome).toBe("protocol-violation");
        expect(await f.journal.read(f.input.connectionId)).toEqual(before);
        expect(f.dispatch).toHaveBeenCalledTimes(scenario === "dispatched" ? 1 : 0);
      }
    },
  );
});
