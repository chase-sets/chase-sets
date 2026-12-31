import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import { ReputationDomainError } from "../domain/common";
import type { ReputationApiEnv } from "./http";
import { createAccountReviewRoutes } from "./route";
import { createReviewRuntime, type ReviewServices } from "./runtime";

const context = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};

function appFor(services: Partial<ReviewServices>) {
  const app = new Hono<ReputationApiEnv>();
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_seller",
      accountId: "acc_seller",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: ["reputation.view", "reputation.manage"],
    } as never);
    c.set("context", context);
    await next();
  });
  app.route("/reviews", createAccountReviewRoutes(services as ReviewServices));
  return (
    path: string,
    body: unknown = { attemptId: "review_answer_identity_0001", orderId: "ord_1", feedback: "Thank you." },
  ) =>
    app.request(`/reviews${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
}

const writes = [
  ["", "submitReview"],
  ["/rev_1/update", "updateReview"],
  ["/rev_1/withdraw", "withdrawReview"],
  ["/rev_1/reply", "submitReviewReply"],
] as const;

afterEach(() => vi.restoreAllMocks());

describe("what a Review write answers when it fails", () => {
  it.each(writes)("keeps a refusal's own words at %s", async (path, service) => {
    for (const [error, code] of [
      [new ReputationDomainError("Rating must be between 1 and 5."), "validation_failed"],
      [new ReputationDomainError("Review is paused while support reviews the order.", "review_held"), "review_held"],
      [new MarketplaceAttemptError("attempt_conflict", "Already used."), "attempt_conflict"],
    ] as const) {
      const response = await appFor({ [service]: vi.fn().mockRejectedValue(error) })(path);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code, message: error.message } });
    }
  });

  it.each(writes)("answers a plain 500 for anything else at %s", async (path, service) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    class SomeOtherDomainError extends Error {
      override name = "SomeOtherDomainError";
    }
    for (const error of [
      new Error('relation "marketplace_review_pages" does not exist'),
      Object.assign(new Error("connection to 10.0.0.1 refused"), { code: "infrastructure_failure" }),
      new SomeOtherDomainError("private words"),
      new TypeError("Cannot read properties of undefined"),
    ]) {
      const response = await appFor({ [service]: vi.fn().mockRejectedValue(error) })(path);
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.code).toBe("internal_error");
      expect(JSON.stringify(body)).not.toContain(error.message);
    }
    expect(log).toHaveBeenCalled();
  });

  describe("a request that names nothing", () => {
    function realApp() {
      const { eventStore } = createInMemoryEventStore();
      return appFor(
        createReviewRuntime({
          eventStore,
          // PostgreSQL refuses a zero character in any text.
          db: {
            query: vi.fn(async (_sql: string, values: readonly unknown[] = []) => {
              if (values.some((value) => typeof value === "string" && value.includes("\0"))) {
                throw new Error("invalid byte sequence for encoding");
              }
              return { rows: [] };
            }),
          } as never,
          checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
        }),
      );
    }
    const review = {
      attemptId: "review_answer_identity_0001",
      orderId: "ord_1",
      subjectAccountId: "acc_buyer",
      rating: 5,
      feedback: "Thank you.",
    };

    it.each([
      ["", { ...review, orderId: "ord_1 2" }, "order"],
      ["", { ...review, orderId: "ord_1\u0000" }, "order"],
      ["", { ...review, subjectAccountId: "acc_buyer\u00002" }, "account"],
      ["/rev_1%202/update", review, "review"],
      ["/rev_1%00/update", review, "review"],
      ["/rev_1%202/withdraw", review, "review"],
      ["/rev_1%00/withdraw", review, "review"],
      ["/rev_1%202/reply", review, "review"],
      ["/rev_1%00/reply", review, "review"],
    ])("refuses at '%s' an id with a character no id has (%#)", async (path, body, named) => {
      const response = await realApp()(path, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "validation_failed", message: expect.stringContaining(`That ${named} ID isn't valid.`) },
      });
    });

    it.each(writes.flatMap(([path]) => ["null", "[]", "7", "{not json", ""].map((body) => [path, body] as const)))(
      "refuses at '%s' the body '%s'",
      async (path, body) => {
        const response = await realApp()(path, body);
        expect(response.status).toBe(400);
        const { message } = (await response.json()).error;
        if (body === "") expect(message).not.toContain("couldn't read");
        else if (!path.endsWith("/withdraw")) expect(message).toMatch(/^We couldn't read this request/);
      },
    );

    it("still takes an order id sent with spaces around it", async () => {
      const response = await realApp()("", { ...review, orderId: " ord_1 " });
      expect(await response.json()).toMatchObject({
        error: { message: "This transaction is not eligible for review yet." },
      });
    });
  });

  it("answers a plain 500 for a stored event this release does not know", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { eventStore } = createInMemoryEventStore();
    await eventStore.appendToStream({
      streamId: "marketplace.review-rev_1",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "marketplace.review.from-a-later-release", payload: { feedback: "PRIVATE" } }],
    });
    const runtime = createReviewRuntime({
      eventStore,
      db: { query: vi.fn(async () => ({ rows: [] })) } as never,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    });
    const response = await appFor(runtime)("/rev_1/reply");
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toMatch(/PRIVATE|later-release/);
  });
});
