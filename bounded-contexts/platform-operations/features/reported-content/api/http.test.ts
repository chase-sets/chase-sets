import { Hono } from "hono";
import type { AuthenticatedApiEnv, ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import { describe, expect, it, vi } from "vitest";
import {
  REPORTED_CONTENT_ACTIONS_BY_TARGET_TYPE,
  ReportedContentActionRejectedError,
  reportedContentActionRejectionCodes,
} from "./contracts";
import { createReportedContentRoutes } from "./http";
import type { ReportedContentServices } from "./runtime";

const actor = Object.freeze({
  sessionId: "ses_synthetic_operator",
  tenantId: "tnt_synthetic_operator",
  userId: "usr_synthetic_operator",
  accountId: "acc_synthetic_operator",
  membershipId: "mbr_synthetic_operator",
  roleKey: "platform-admin",
  permissions: Object.freeze(["support.manage", "reported-content.view"]),
}) satisfies ResolvedActor;
const context = Object.freeze({
  tenantId: "tnt_synthetic_operator",
  audit: Object.freeze({ performedByUserId: "usr_synthetic_operator", forAccountId: "acc_synthetic_operator" }),
}) satisfies EventStoreContext;
const recorded = { actionId: "action_synthetic_operator", recordedAt: "2026-10-06T12:00:00.000Z" };

describe("a refused reported-content command", () => {
  const app = (error: Error) => {
    const refuse = vi.fn(async () => Promise.reject(error));
    const routes = new Hono<AuthenticatedApiEnv>();
    routes.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", context);
      await next();
    });
    routes.route(
      "/",
      createReportedContentRoutes({
        recordModerationAction: refuse,
        acknowledge: refuse,
      } as unknown as ReportedContentServices),
    );
    return routes;
  };

  it("says in its own sentence why each action was refused and what to do", async () => {
    const messages = new Set<string>();
    for (const code of reportedContentActionRejectionCodes) {
      const refused = app(new ReportedContentActionRejectedError(code));
      const action = await refused.request("/listing/lst_1/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unlist", note: "secret note" }),
      });
      const acknowledge = await refused.request("/listing/lst_1/acknowledge", { method: "POST" });
      const [status, named] = code === "action-outdated" ? [409, "action_outdated"] : [400, "validation_failed"];
      expect([action.status, acknowledge.status]).toEqual([status, status]);
      const answer = (await action.json()) as { error: { code: string; reason: string; message: string } };
      expect(answer.error).toMatchObject({ code: named, reason: code });
      expect(answer.error.message).toMatch(/^[A-Z].+\.$/);
      expect(answer.error.message).not.toContain("secret note");
      expect(await acknowledge.json()).toEqual(answer);
      messages.add(answer.error.message);
    }
    expect(messages.size).toBe(reportedContentActionRejectionCodes.length);
  });

  it("asks for the note an action needs", async () => {
    const response = await app(new ReportedContentActionRejectedError("note-required")).request(
      "/review/rev_1/actions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "withdraw-review" }),
      },
    );
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "This action needs a note. Write why you are doing it, then choose the action again." },
    });
  });
});

describe("reported-content HTTP authorization", () => {
  it("gives the runtime the id and the latest action the page sent, and refuses an id that is not a moderation action's", async () => {
    const record = vi.fn<ReportedContentServices["recordModerationAction"]>().mockResolvedValue(recorded);
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", context);
      await next();
    });
    app.route(
      "/",
      createReportedContentRoutes({ recordModerationAction: record } as unknown as ReportedContentServices),
    );
    const post = (id: string, seen = "none") =>
      app.request("/listing/lst_1/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": id, "If-Match": `"${seen}"` },
        body: JSON.stringify({ action: "dismiss" }),
      });

    const actionId = createId("rca");
    expect((await post(actionId)).status).toBe(200);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ actionId, seen: -Infinity }), context);
    expect((await post(actionId, "2026-12-28 12:49:43.1+00")).status).toBe(200);
    const seen = Date.parse("2026-12-28T12:49:43.100Z");
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ actionId, seen }), context);

    for (const wrong of ["", "rca_1", createId("raa"), actionId.toLowerCase()]) {
      const response = await post(wrong);
      expect(response.status, wrong).toBe(400);
      expect(await response.json()).toMatchObject({ error: { reason: "invalid-request" } });
    }
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("names reported content when it refuses someone without the grant", async () => {
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { ...actor, permissions: ["platform-feedback.view"] });
      c.set("context", context);
      await next();
    });
    app.route("/", createReportedContentRoutes({} as ReportedContentServices));
    const response = await app.request("/listing/lst_1/actions", { method: "POST" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: "authorization_forbidden", message: "You don't have access to reported content." },
    });
  });

  it("authorizes reported-content with the reported-content grant", async () => {
    const services = {
      listReportedContentQueue: vi
        .fn<ReportedContentServices["listReportedContentQueue"]>()
        .mockResolvedValue({ items: [], total: 0 }),
      getReportedContentQueueItem: vi
        .fn<ReportedContentServices["getReportedContentQueueItem"]>()
        .mockResolvedValue(null),
      getReportedContentQueueMetrics: vi
        .fn<ReportedContentServices["getReportedContentQueueMetrics"]>()
        .mockResolvedValue({
          total_count: 0,
          needs_review_count: 0,
          auto_unlisted_count: 0,
        }),
      recordModerationAction: vi.fn<ReportedContentServices["recordModerationAction"]>().mockResolvedValue(recorded),
      acknowledge: vi
        .fn<ReportedContentServices["acknowledge"]>()
        .mockResolvedValue({ acknowledgedAt: recorded.recordedAt }),
    } satisfies ReportedContentServices;
    const actions = Object.entries(REPORTED_CONTENT_ACTIONS_BY_TARGET_TYPE).flatMap(([targetType, targetActions]) =>
      targetActions.map((action) => ({ targetType, action })),
    );
    const reads = [
      { path: "/", call: services.listReportedContentQueue, status: 200 },
      { path: "/metrics", call: services.getReportedContentQueueMetrics, status: 200 },
      { path: "/listing/listing_synthetic", call: services.getReportedContentQueueItem, status: 404 },
    ];
    for (const granted of [true, false]) {
      vi.clearAllMocks();
      const app = new Hono<AuthenticatedApiEnv>();
      app.use("*", async (c, next) => {
        c.set(
          "actor",
          granted
            ? actor
            : { ...actor, permissions: actor.permissions.filter((key) => key !== "reported-content.view") },
        );
        c.set("context", context);
        await next();
      });
      app.route("/", createReportedContentRoutes(services));
      const ack = await app.request("/listing/listing_synthetic/acknowledge", { method: "POST" });
      expect(ack.status).toBe(granted ? 200 : 403);
      expect(services.acknowledge).toHaveBeenCalledTimes(granted ? 1 : 0);
      for (const read of reads) {
        const response = await app.request(read.path);
        expect(response.status).toBe(granted ? read.status : 403);
        expect(read.call).toHaveBeenCalledTimes(granted ? 1 : 0);
        if (!granted) {
          expect(await response.json()).toMatchObject({ error: { code: "authorization_forbidden" } });
        }
      }
      for (const { targetType, action } of actions) {
        const body = Object.freeze({ action, note: "Synthetic operator evidence" });
        const target = `${targetType}/target_synthetic`;
        const response = await app.request(`/${target}/actions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(granted ? 200 : 403);
        if (granted) {
          expect(await response.json()).toEqual({ id: recorded.actionId, recordedAt: recorded.recordedAt });
          expect(services.recordModerationAction).toHaveBeenLastCalledWith(
            {
              targetType: target.split("/")[0],
              targetId: "target_synthetic",
              action,
              note: body.note,
              operatorUserId: actor.userId,
            },
            context,
          );
        } else {
          expect(await response.json()).toMatchObject({ error: { code: "authorization_forbidden" } });
          expect(services.recordModerationAction).not.toHaveBeenCalled();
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
