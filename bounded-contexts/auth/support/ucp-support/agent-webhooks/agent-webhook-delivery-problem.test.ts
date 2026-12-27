import { describe, expect, it } from "vitest";
import { agentWebhookDeliveryProblem } from "./agent-webhook-delivery-problem";
import type { AgentWebhookDeliverySummary } from "./agent-webhook-outbox";

const callback = { url: "https://agent.example/hooks", savedAt: "2026-07-01T00:00:00.000Z" };
const early = "2026-07-02T00:00:00.000Z";
const late = "2026-07-03T00:00:00.000Z";

type Result = Pick<AgentWebhookDeliverySummary, "status" | "lastError" | "lastResponseStatus">;

function delivery(result: Partial<Result>, updatedAt = late, callbackUrl = callback.url) {
  return { status: "pending", lastError: null, lastResponseStatus: null, callbackUrl, updatedAt, ...result } as const;
}

const answered = (status: number): Partial<Result> => ({
  lastError: `callback responded ${status}`,
  lastResponseStatus: status,
});

describe("agentWebhookDeliveryProblem", () => {
  it.each([
    ["redirected", answered(301)],
    ["redirected", answered(302)],
    ["redirected", answered(303)],
    ["redirected", answered(307)],
    ["redirected", answered(308)],
    ["error-status", answered(304)],
    ["error-status", answered(404)],
    ["error-status", answered(500)],
    ["destination-refused", { lastError: "callback_destination_refused" }],
    ["no-answer", { lastError: "delivery_transport_unavailable" }],
    ["no-answer", { lastError: "delivery_outcome_unknown" }],
  ] as const)("is %s for %j, retrying or given up", (reason, result) => {
    for (const status of ["pending", "failed"] as const) {
      expect(agentWebhookDeliveryProblem([delivery({ ...result, status })], callback)).toEqual({
        reason,
        response_status: "lastResponseStatus" in result ? result.lastResponseStatus : null,
        at: late,
      });
    }
  });

  it.each([
    ["no delivery was made", []],
    ["a delivery has not been tried yet", [delivery({})]],
    [
      "the last delivery arrived",
      [delivery(answered(500), early), delivery({ status: "sent", lastResponseStatus: 204 })],
    ],
    ["the failure was at another address", [delivery(answered(500), late, "https://agent.example/old-hooks")]],
    ["the failure is from before the address was saved", [delivery(answered(500), "2026-06-30T00:00:00.000Z")]],
    ["a delivery is being sent again now", [delivery({ ...answered(500), status: "sending" })]],
    ["the grant was revoked", [delivery({ status: "failed", lastError: "agent_grant_revoked" })]],
    ["the platform could not start the delivery", [delivery({ lastError: "delivery_admission_unavailable" })]],
  ])("is nothing when %s", (_name, deliveries) => {
    expect(agentWebhookDeliveryProblem(deliveries, callback)).toBeNull();
  });

  it("uses the newest result, whatever order the deliveries come in", () => {
    const deliveries = [
      delivery(answered(500), early),
      delivery({ lastError: "callback_destination_refused" }, late),
      delivery({ status: "sent", lastResponseStatus: 200 }, early),
    ];
    for (const list of [deliveries, [...deliveries].reverse()]) {
      expect(agentWebhookDeliveryProblem(list, callback)).toMatchObject({ reason: "destination-refused", at: late });
    }
  });

  it("does not let a result that says nothing about the address hide one that does", () => {
    expect(
      agentWebhookDeliveryProblem(
        [delivery({ status: "failed", lastError: "agent_grant_revoked" }), delivery(answered(500), early)],
        callback,
      ),
    ).toMatchObject({ reason: "error-status", at: early });
  });

  it("reads a save time the database returned as a date", () => {
    const saved = { url: callback.url, savedAt: new Date(callback.savedAt) };
    expect(agentWebhookDeliveryProblem([delivery(answered(500))], saved)).toMatchObject({ reason: "error-status" });
    expect(agentWebhookDeliveryProblem([delivery(answered(500))], { url: callback.url, savedAt: null })).not.toBeNull();
  });
});
