import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { buildPaymentsApi } from "../../../api";
import { createRefundOperatorRoutes } from "./route";
import type { ResumeParkedRefundOutcome } from "./runtime";

const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
};

function operatorApp(
  outcome: ResumeParkedRefundOutcome,
  variables: { permissions?: readonly string[]; signedIn?: boolean; context?: boolean } = {},
) {
  const resumeParkedRefund = vi.fn(async () => outcome);
  const app = new Hono<AuthenticatedApiEnv>();
  app.use("*", async (c, next) => {
    c.set(
      "actor",
      variables.signedIn === false
        ? null
        : ({ accountId: "acc_platform", permissions: variables.permissions ?? ["support.remedies.retry"] } as never),
    );
    c.set("context", variables.signedIn === false || variables.context === false ? null : (context as never));
    await next();
  });
  app.route("/admin", createRefundOperatorRoutes({ resumeParkedRefund }));
  const resume = (refundId = "rfd_parked") => app.request(`/admin/refunds/${refundId}/resume`, { method: "POST" });
  return { resume, resumeParkedRefund };
}

const resumed = {
  outcome: "resumed",
  refundId: "rfd_parked",
  amount: "10.00",
  idempotencyKey: "payments:refund:rfd_parked",
  newIdempotencyKey: false,
} as const;

describe("refund operator routes", () => {
  it("resumes a parked refund for an operator and returns what was decided", async () => {
    const { resume, resumeParkedRefund } = operatorApp(resumed);

    const response = await resume();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(resumed);
    expect(resumeParkedRefund).toHaveBeenCalledExactlyOnceWith("rfd_parked", context);
  });

  it.each([
    ["nobody is signed in", { signedIn: false }, 401, "authentication_required"],
    ["the request carries no command context", { context: false }, 401, "authentication_required"],
    ["the actor is not an operator", { permissions: ["orders.manage", "orders.view"] }, 403, "authorization_forbidden"],
    [
      "the actor only reads support cases",
      { permissions: ["support.view", "support.manage"] },
      403,
      "authorization_forbidden",
    ],
  ] as const)("changes nothing when %s", async (_case, variables, status, code) => {
    const { resume, resumeParkedRefund } = operatorApp(resumed, variables);

    const response = await resume();

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(resumeParkedRefund).not.toHaveBeenCalled();
  });

  it.each([
    ["refund_not_found", 404],
    ["refund_processor_state_unknown", 409],
    ["refund_processor_mismatch", 409],
    ["refund_processor_unrecorded_refunds", 409],
  ] as const)("reports a resume left unchanged for %s", async (code, status) => {
    const { resume } = operatorApp({
      outcome: "refused",
      refundId: "rfd_parked",
      code,
      reason: "Nothing was changed.",
    });

    const response = await resume();

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      error: { code, message: "Nothing was changed." },
      refundId: "rfd_parked",
    });
  });

  it.each([
    { outcome: "not-parked", refundId: "rfd_parked", status: "pending" },
    { outcome: "at-processor", refundId: "rfd_parked", processorRefundReference: "re_held" },
    { outcome: "completed", refundId: "rfd_parked", processorRefundReference: "re_done" },
  ] as const)("reports $outcome without an error", async (outcome) => {
    const { resume } = operatorApp(outcome);

    const response = await resume();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(outcome);
  });

  it("is mounted with the Payments API only when refund services are present", async () => {
    const resumeParkedRefund = vi.fn(async () => resumed);
    const withRefunds = buildPaymentsApi({ payments: {}, refunds: { resumeParkedRefund } } as never);
    const withoutRefunds = buildPaymentsApi({} as never);

    // Nobody is signed in on either: the route answers on one and does not exist on the other.
    expect((await withRefunds.request("/admin/refunds/rfd_parked/resume", { method: "POST" })).status).toBe(401);
    expect((await withoutRefunds.request("/admin/refunds/rfd_parked/resume", { method: "POST" })).status).toBe(404);
    expect(resumeParkedRefund).not.toHaveBeenCalled();
  });
});
