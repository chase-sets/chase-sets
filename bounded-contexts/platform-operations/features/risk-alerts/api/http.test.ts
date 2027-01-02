import { Hono } from "hono";
import type { AuthenticatedApiEnv, ResolvedActor } from "@chase-sets/auth-context";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { describe, expect, it, vi } from "vitest";
import { RiskAlertActionRejectedError } from "./contracts";
import type { PayoutReviewHoldCrossContextPort } from "./cross-context";
import { createRiskAlertRoutes } from "./http";
import { createRiskAlertRuntime, type RiskAlertServices } from "./runtime";

const actor = Object.freeze({
  sessionId: "ses_synthetic_operator",
  tenantId: "tnt_synthetic_operator",
  userId: "usr_synthetic_operator",
  accountId: "acc_synthetic_operator",
  membershipId: "mbr_synthetic_operator",
  roleKey: "platform-admin",
  permissions: Object.freeze(["support.manage", "reported-content.view", "payout-review-holds.manage"]),
}) satisfies ResolvedActor;
const context = Object.freeze({
  tenantId: "tnt_synthetic_operator",
  audit: Object.freeze({ performedByUserId: "usr_synthetic_operator", forAccountId: "acc_synthetic_operator" }),
}) satisfies EventStoreContext;
const recorded = { actionId: "action_synthetic_operator", recordedAt: "2026-10-06T12:00:00.000Z" };

function authorizedApp(services: RiskAlertServices) {
  const app = new Hono<AuthenticatedApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("context", context);
    await next();
  });
  app.route("/", createRiskAlertRoutes(services));
  return app;
}

function realRuntimeApp(options: Readonly<{ candidate?: boolean; missing?: boolean }> = {}) {
  const appendToStream = vi.fn().mockResolvedValue([]);
  const placeRiskAlertHold = vi
    .fn<PayoutReviewHoldCrossContextPort["placeRiskAlertHold"]>()
    .mockResolvedValue({ outcome: "placed", version: 1 });
  const query = vi.fn().mockResolvedValue({
    rows: options.missing
      ? []
      : [
          {
            alert_id: "alert_synthetic",
            account_id: "acc_synthetic_flagged_seller",
            manual_payout_review_candidate: options.candidate ?? false,
          },
        ],
  });
  const db = { query } as unknown as PgQueryable;
  const eventStore = { appendToStream } as unknown as EventStore;
  const app = authorizedApp(
    createRiskAlertRuntime({ db, eventStore, payoutReviewHoldCrossContext: { placeRiskAlertHold } }),
  );
  return { app, appendToStream, placeRiskAlertHold };
}

describe("risk-alerts HTTP authorization", () => {
  it("authorizes risk alerts with the reported-content grant", async () => {
    const services = {
      listRiskAlertQueue: vi.fn<RiskAlertServices["listRiskAlertQueue"]>().mockResolvedValue({ items: [], total: 0 }),
      getRiskAlertQueueItem: vi.fn<RiskAlertServices["getRiskAlertQueueItem"]>().mockResolvedValue(null),
      getRiskAlertQueueMetrics: vi.fn<RiskAlertServices["getRiskAlertQueueMetrics"]>().mockResolvedValue({
        total_count: 0,
        needs_review_count: 0,
        manual_payout_review_candidate_count: 0,
      }),
      recordRiskAlertAction: vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockResolvedValue(recorded),
    } satisfies RiskAlertServices;
    const actions = ["acknowledge", "request-manual-payout-review"] as const;
    const reads = [
      { path: "/", call: services.listRiskAlertQueue, status: 200 },
      { path: "/metrics", call: services.getRiskAlertQueueMetrics, status: 200 },
      { path: "/alert_synthetic", call: services.getRiskAlertQueueItem, status: 404 },
    ];
    for (const granted of [true, false]) {
      vi.clearAllMocks();
      const app = new Hono<AuthenticatedApiEnv>();
      app.use("*", async (c, next) => {
        c.set(
          "actor",
          granted
            ? actor
            : {
                ...actor,
                permissions: actor.permissions.filter(
                  (key) => key !== "reported-content.view" && key !== "payout-review-holds.manage",
                ),
              },
        );
        c.set("context", context);
        await next();
      });
      app.route("/", createRiskAlertRoutes(services));
      for (const read of reads) {
        const response = await app.request(read.path);
        expect(response.status).toBe(granted ? read.status : 403);
        expect(read.call).toHaveBeenCalledTimes(granted ? 1 : 0);
        if (!granted) {
          expect(await response.json()).toMatchObject({ error: { code: "authorization_forbidden" } });
        } else if (read.status === 404) {
          expect(await response.json()).toEqual({
            error: {
              code: "not_found",
              message: "This alert isn't in the queue any more. Go back to Risk Alerts and open it from the list.",
            },
          });
        }
      }
      for (const action of actions) {
        const body = Object.freeze({ action, note: "Synthetic operator evidence" });
        const target = "alert_synthetic";
        const response = await app.request(`/${target}/actions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(granted ? 200 : 403);
        if (granted) {
          expect(await response.json()).toEqual({ id: recorded.actionId, recordedAt: recorded.recordedAt });
          expect(services.recordRiskAlertAction).toHaveBeenLastCalledWith(
            {
              alertId: target,
              action,
              note: body.note,
              operatorUserId: actor.userId,
              ...(action === "request-manual-payout-review" ? { actorPermissions: actor.permissions } : {}),
            },
            context,
          );
        } else {
          expect(await response.json()).toMatchObject({ error: { code: "authorization_forbidden" } });
          expect(services.recordRiskAlertAction).not.toHaveBeenCalled();
        }
      }
      if (!granted) {
        for (const service of Object.values(services)) {
          if (typeof service === "function") expect(service).not.toHaveBeenCalled();
        }
      }
    }
  });
});

describe("risk-alert request-manual-payout-review action", () => {
  const knownAlertId = "alert_synthetic_known";
  const flaggedAccountId = "acc_synthetic_flagged_seller";

  function createActionHarness(
    options: Readonly<{ permissions?: readonly string[]; payoutReviewHoldMounted?: boolean }> = {},
  ) {
    const calls: string[] = [];
    const db = {
      query: vi.fn(async (_sql: string, params: readonly unknown[] = []) => ({
        rows:
          params[0] === knownAlertId
            ? [{ alert_id: knownAlertId, account_id: flaggedAccountId, manual_payout_review_candidate: true }]
            : [],
      })),
    };
    const placeRiskAlertHold = vi.fn<PayoutReviewHoldCrossContextPort["placeRiskAlertHold"]>(async () => {
      calls.push("hold");
      return { outcome: "placed", version: 1 };
    });
    const appendToStream = vi.fn(async () => {
      calls.push("action");
      return [];
    });
    const services = createRiskAlertRuntime({
      db: db as never,
      eventStore: { appendToStream } as never,
      ...(options.payoutReviewHoldMounted === false ? {} : { payoutReviewHoldCrossContext: { placeRiskAlertHold } }),
    });
    const permissions = options.permissions ?? actor.permissions;
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { ...actor, permissions });
      c.set("context", context);
      await next();
    });
    app.route("/", createRiskAlertRoutes(services));
    const post = (alertId: string, body: Record<string, unknown>) =>
      app.request(`/${alertId}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    return { post, placeRiskAlertHold, appendToStream, calls, permissions };
  }

  it.each([
    ["a missing note", undefined, `Risk alert ${knownAlertId}`],
    ["a whitespace note", "   \n", `Risk alert ${knownAlertId}`],
    ["a padded note", "  Seller chargeback spike  ", "Seller chargeback spike"],
    ["a 500-character note", "n".repeat(500), "n".repeat(500)],
  ])("places the risk-alert hold before recording the action for %s", async (_name, note, reason) => {
    const harness = createActionHarness();
    const response = await harness.post(knownAlertId, { action: "request-manual-payout-review", note });

    expect(response.status).toBe(200);
    expect(harness.calls).toEqual(["hold", "action"]);
    expect(harness.placeRiskAlertHold).toHaveBeenCalledWith(
      { accountId: flaggedAccountId, reason, sourceReference: knownAlertId, actorPermissions: harness.permissions },
      context,
    );
    expect(harness.appendToStream).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `platform-operations.risk-alert-${knownAlertId}`,
        events: [
          expect.objectContaining({
            eventType: "platform-operations.risk-alert.action-recorded",
            payload: expect.objectContaining({ action: "request-manual-payout-review", alertId: knownAlertId }),
          }),
        ],
      }),
    );
  });

  it("appends to neither stream when the note, permission, alert or Settlement port refuses", async () => {
    const tooLong = createActionHarness();
    const tooLongResponse = await tooLong.post(knownAlertId, {
      action: "request-manual-payout-review",
      note: "n".repeat(501),
    });
    expect(tooLongResponse.status).toBe(400);
    expect(await tooLongResponse.json()).toEqual({
      error: {
        code: "validation_failed",
        reason: "note-too-long",
        message:
          "The note is too long for a payout review. Shorten it to 500 characters or fewer, then choose the action again.",
      },
    });

    const unknown = createActionHarness();
    const unknownResponse = await unknown.post("alert_synthetic_unknown", { action: "request-manual-payout-review" });
    expect(unknownResponse.status).toBe(404);
    expect(await unknownResponse.json()).toMatchObject({ error: { code: "not_found", reason: "alert-not-found" } });

    // Alert queue access alone does not grant the Settlement hold.
    const queueOnly = createActionHarness({ permissions: ["support.manage", "reported-content.view"] });
    const queueOnlyResponse = await queueOnly.post(knownAlertId, { action: "request-manual-payout-review" });
    expect(queueOnlyResponse.status).toBe(403);
    expect(await queueOnlyResponse.json()).toEqual({
      error: {
        code: "authorization_forbidden",
        message:
          "You don't have permission to hold this account's payouts. Ask someone who does to request the review.",
      },
    });
    const outsider = createActionHarness({ permissions: ["support.manage"] });
    const outsiderResponse = await outsider.post(knownAlertId, { action: "acknowledge" });
    expect(outsiderResponse.status).toBe(403);
    expect(await outsiderResponse.json()).toEqual({
      error: { code: "authorization_forbidden", message: "You don't have access to risk alerts." },
    });

    // A fault on our side is not a refusal the operator can act on, so its text stays in the log.
    const unmounted = createActionHarness({ payoutReviewHoldMounted: false });
    const unmountedResponse = await unmounted.post(knownAlertId, { action: "request-manual-payout-review" });
    expect(unmountedResponse.status).toBe(500);
    expect(await unmountedResponse.text()).not.toContain("mounted");

    for (const harness of [tooLong, unknown, queueOnly, outsider, unmounted]) {
      expect(harness.placeRiskAlertHold).not.toHaveBeenCalled();
      expect(harness.appendToStream).not.toHaveBeenCalled();
    }
  });

  it("records acknowledge without a hold for an actor without the hold permission", async () => {
    const harness = createActionHarness({ permissions: ["reported-content.view"] });
    const response = await harness.post(knownAlertId, { action: "acknowledge", note: "Reviewed" });

    expect(response.status).toBe(200);
    expect(harness.calls).toEqual(["action"]);
    expect(harness.appendToStream).toHaveBeenCalledWith(
      expect.objectContaining({
        events: [
          expect.objectContaining({
            payload: expect.objectContaining({ action: "acknowledge", note: "Reviewed", operatorUserId: actor.userId }),
          }),
        ],
      }),
    );
    const unknownAcknowledge = await harness.post("alert_synthetic_unknown", { action: "acknowledge" });
    expect(unknownAcknowledge.status).toBe(404);
    expect(harness.placeRiskAlertHold).not.toHaveBeenCalled();
    expect(harness.appendToStream).toHaveBeenCalledTimes(1);
  });
});

describe("risk-alerts HTTP action outcomes", () => {
  function servicesForAction(recordRiskAlertAction: RiskAlertServices["recordRiskAlertAction"]): RiskAlertServices {
    return {
      listRiskAlertQueue: vi.fn<RiskAlertServices["listRiskAlertQueue"]>().mockResolvedValue({ items: [], total: 0 }),
      getRiskAlertQueueItem: vi.fn<RiskAlertServices["getRiskAlertQueueItem"]>().mockResolvedValue(null),
      getRiskAlertQueueMetrics: vi.fn<RiskAlertServices["getRiskAlertQueueMetrics"]>().mockResolvedValue({
        total_count: 0,
        needs_review_count: 0,
        manual_payout_review_candidate_count: 0,
      }),
      recordRiskAlertAction,
    };
  }

  it("risk alert action appends for an allowed action", async () => {
    const record = vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockResolvedValue(recorded);
    const app = authorizedApp(servicesForAction(record));

    for (const action of ["request-manual-payout-review", "acknowledge"] as const) {
      const response = await app.request("/alert_synthetic/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, note: "Synthetic operator evidence" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: recorded.actionId, recordedAt: recorded.recordedAt });
    }
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("risk alert action refuses a non-candidate payout review", async () => {
    const record = vi
      .fn<RiskAlertServices["recordRiskAlertAction"]>()
      .mockRejectedValue(new RiskAlertActionRejectedError("action-not-allowed"));
    const app = authorizedApp(servicesForAction(record));

    const response = await app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request-manual-payout-review" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "validation_failed",
        reason: "action-not-allowed",
        message: "This alert doesn't qualify for a manual payout review. Acknowledge it instead.",
      },
    });
  });

  it("risk alert action refuses an unknown alert", async () => {
    const record = vi
      .fn<RiskAlertServices["recordRiskAlertAction"]>()
      .mockRejectedValue(new RiskAlertActionRejectedError("alert-not-found"));
    const app = authorizedApp(servicesForAction(record));

    const response = await app.request("/alert_missing/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "acknowledge" }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "not_found",
        reason: "alert-not-found",
        message: "This alert isn't in the queue any more. Go back to Risk Alerts and open it from the list.",
      },
    });
  });

  it("says that another change got in first, and not what the event store said", async () => {
    const conflict = Object.assign(new Error("Stream settlement.payout-review-hold-acc_1 is at version 4."), {
      code: "concurrency_conflict",
    });
    const record = vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockRejectedValue(conflict);
    const response = await authorizedApp(servicesForAction(record)).request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request-manual-payout-review" }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: "conflict",
        message:
          "This account's payout hold changed at the same moment. Check the alert, then choose the action again.",
      },
    });
  });

  it.each([
    ["an unexpected failure", async () => new Error("synthetic store failure")],
    ["an action that may be stored", lostCommitAnswer],
  ])("does not answer %s as a refusal", async (_, failure) => {
    const record = vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockRejectedValue(await failure());
    const response = await authorizedApp(servicesForAction(record)).request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "acknowledge" }),
    });

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("synthetic store failure");
  });

  it("risk alert action names the invalid-action refusal", async () => {
    const record = vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockResolvedValue(recorded);
    const app = authorizedApp(servicesForAction(record));

    const response = await app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "invalid-action" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "validation_failed",
        reason: "invalid-request",
        message: "The request was incomplete. Reload the page and choose the action again.",
      },
    });
    expect(record).not.toHaveBeenCalled();
  });

  it("gives the runtime the id and the latest action the page sent, and refuses an id that is not a risk alert action's", async () => {
    const record = vi.fn<RiskAlertServices["recordRiskAlertAction"]>().mockResolvedValue(recorded);
    const app = authorizedApp(servicesForAction(record));
    const post = (id: string, seen = "none") =>
      app.request("/alert_synthetic/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": id, "If-Match": `"${seen}"` },
        body: JSON.stringify({ action: "acknowledge" }),
      });

    const actionId = createId("raa");
    expect((await post(actionId)).status).toBe(200);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ actionId, seen: -Infinity }), context);
    expect((await post(actionId, "2026-12-28 12:49:43.1+00")).status).toBe(200);
    const seen = Date.parse("2026-12-28T12:49:43.100Z");
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ actionId, seen }), context);

    for (const wrong of ["", "raa_1", createId("rca"), actionId.toLowerCase()]) {
      const response = await post(wrong);
      expect(response.status, wrong).toBe(400);
      expect(await response.json()).toMatchObject({ error: { reason: "invalid-request" } });
    }
    expect(record).toHaveBeenCalledTimes(2);
  });
});

describe("risk-alerts HTTP action outcomes on the real runtime", () => {
  it.each(["null", "false", "17", '"acknowledge"', "[]", "bad json"])(
    "rejects an invalid JSON body (%s) without either write",
    async (body) => {
      const { app, appendToStream, placeRiskAlertHold } = realRuntimeApp({ candidate: true });
      const response = await app.request("/alert_synthetic/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
      expect(appendToStream).not.toHaveBeenCalled();
      expect(placeRiskAlertHold).not.toHaveBeenCalled();
    },
  );

  it("risk alert action refuses a non-candidate payout review without appending", async () => {
    const { app, appendToStream, placeRiskAlertHold } = realRuntimeApp({ candidate: false });

    const response = await app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request-manual-payout-review" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "validation_failed",
        reason: "action-not-allowed",
        message: "This alert doesn't qualify for a manual payout review. Acknowledge it instead.",
      },
    });
    expect(placeRiskAlertHold).not.toHaveBeenCalled();
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it("risk alert action refuses an unknown alert without appending", async () => {
    const { app, appendToStream, placeRiskAlertHold } = realRuntimeApp({ missing: true });

    const response = await app.request("/alert_missing/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "acknowledge" }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "not_found",
        reason: "alert-not-found",
        message: "This alert isn't in the queue any more. Go back to Risk Alerts and open it from the list.",
      },
    });
    expect(placeRiskAlertHold).not.toHaveBeenCalled();
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it.each([
    [
      "own-account",
      403,
      "authorization_forbidden",
      "You belong to this account, so you can't hold its payouts. Ask someone who doesn't to request the review.",
    ],
    [
      "accounts-unread",
      503,
      "operator_accounts_unavailable",
      "We couldn't check which accounts you belong to, so nothing was saved. Try again in a few minutes.",
    ],
  ] as const)("records no review when Settlement refuses the hold (%s)", async (reason, status, code, message) => {
    const { app, appendToStream, placeRiskAlertHold } = realRuntimeApp({ candidate: true });
    placeRiskAlertHold.mockResolvedValue({ outcome: "refused", reason });

    const response = await app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request-manual-payout-review" }),
    });

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code, reason, message } });
    expect(appendToStream).not.toHaveBeenCalled();
  });

  it("risk alert action appends allowed actions through the real runtime", async () => {
    const candidate = realRuntimeApp({ candidate: true });
    const candidateResponse = await candidate.app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request-manual-payout-review" }),
    });
    expect(candidateResponse.status).toBe(200);
    expect(await candidateResponse.json()).toEqual({
      id: expect.any(String),
      recordedAt: expect.any(String),
    });
    expect(candidate.placeRiskAlertHold).toHaveBeenCalledExactlyOnceWith(
      {
        accountId: "acc_synthetic_flagged_seller",
        reason: "Risk alert alert_synthetic",
        sourceReference: "alert_synthetic",
        actorPermissions: actor.permissions,
      },
      context,
    );
    expect(candidate.placeRiskAlertHold).toHaveBeenCalledBefore(candidate.appendToStream);
    expect(candidate.appendToStream).toHaveBeenCalledTimes(1);

    const nonCandidate = realRuntimeApp({ candidate: false });
    const acknowledgeResponse = await nonCandidate.app.request("/alert_synthetic/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "acknowledge" }),
    });
    expect(acknowledgeResponse.status).toBe(200);
    expect(await acknowledgeResponse.json()).toEqual({
      id: expect.any(String),
      recordedAt: expect.any(String),
    });
    expect(nonCandidate.appendToStream).toHaveBeenCalledTimes(1);
    expect(nonCandidate.placeRiskAlertHold).not.toHaveBeenCalled();
  });
});
