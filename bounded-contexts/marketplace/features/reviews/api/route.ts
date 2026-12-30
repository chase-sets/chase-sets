import { t } from "@chase-sets/localization";
import { createConfiguredInMemoryRateLimiter, rateLimitExceededJsonResponse } from "@chase-sets/http/rate-limit";
import { Hono, type Context } from "hono";
import { readJsonFields } from "../../../support/request-support/json-body";
import type { ReputationApiEnv } from "./http";
import type { ReviewServices } from "./runtime";
import { ReputationDomainError } from "../domain/common";
import { AuthoredTextRejectedError } from "../domain/authored-text-safeguard";
import { authoredTextRecoveryMessage } from "../ui/authored-text-recovery";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import { marketplaceReceiptResponse } from "../../mutation-recovery/api/receipt";

const REVIEW_AUTHORING_RATE_LIMIT_SURFACE = "marketplace.review.authoring";

function readRoleFilter(value: string | undefined): "seller" | "buyer" | undefined {
  return value === "seller" || value === "buyer" ? value : undefined;
}

function requireReviewAccess(
  c: {
    get(key: "actor"): ReputationApiEnv["Variables"]["actor"];
  },
  permission: "reputation.view" | "reputation.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("reputation.features.reviews.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authorization_forbidden", message: t("reputation.features.reviews.api.route.forbidden") },
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

/** A refusal says why. Anything else is a fault of ours, and its words can hold stored data. */
function reviewErrorResponse(c: Context<ReputationApiEnv>, error: unknown) {
  if (error instanceof AuthoredTextRejectedError) {
    const message = authoredTextRecoveryMessage(error.code) ?? error.message;
    return c.json({ error: { code: error.code, message } }, 400);
  }
  if (error instanceof ReputationDomainError || error instanceof MarketplaceAttemptError) {
    return c.json({ error: { code: error.code, message: error.message } }, 400);
  }
  // The central handler answers a write that lost a race as a conflict to try again.
  if ((error as { code?: unknown } | null)?.code === "concurrency_conflict") throw error;
  throw new Error("Review command failed.", { cause: error });
}

export function createPublicReputationRoutes(services: ReviewServices) {
  const app = new Hono<ReputationApiEnv>();

  app.get("/:accountId/review-summary", async (c) => {
    const summary = await services.getPublicAccountSummary(c.req.param("accountId"));
    return c.json(summary);
  });

  app.get("/:accountId/reviews", async (c) => {
    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const accountId = c.req.param("accountId");
    const actor = c.get("actor");
    const result = await services.listPublicAccountReviews({
      accountId,
      role: readRoleFilter(c.req.query("role")),
      limit,
      offset,
      // The account's own reviews page reads this list and links each order.
      includeOrder: actor?.accountId === accountId && actor.permissions.includes("reputation.view"),
    });

    c.header("Cache-Control", "private, no-store");
    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
    });
  });

  return app;
}

export function createAccountReviewRoutes(services: ReviewServices) {
  const app = new Hono<ReputationApiEnv>();
  // One bucket per authenticated account across Review submission, update, and
  // Response, so retrying rejected text cannot flood the domain. Built with the
  // route set (once per API process) so test apps never share buckets.
  const authoringRateLimiter = createConfiguredInMemoryRateLimiter(REVIEW_AUTHORING_RATE_LIMIT_SURFACE, {
    max: 30,
    windowMs: 10 * 60 * 1000,
  });
  function rateLimitedAuthoring(accountId: string) {
    const decision = authoringRateLimiter.check(`account:${accountId}`);
    return decision.limited ? rateLimitExceededJsonResponse(REVIEW_AUTHORING_RATE_LIMIT_SURFACE, decision) : null;
  }

  app.get("/written", async (c) => {
    const access = requireReviewAccess(c, "reputation.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const result = await services.listWrittenReviews({
      authorAccountId: access.actor.accountId,
      role: readRoleFilter(c.req.query("role")),
      limit,
      offset,
    });

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
    });
  });

  app.get("/received", async (c) => {
    const access = requireReviewAccess(c, "reputation.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const result = await services.listReceivedReviews({
      subjectAccountId: access.actor.accountId,
      role: readRoleFilter(c.req.query("role")),
      limit,
      offset,
    });

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
    });
  });

  app.get("/opportunities/orders/:orderId", async (c) => {
    const access = requireReviewAccess(c, "reputation.view");
    if (access.response) {
      return access.response;
    }

    const opportunity = await services.getOrderReviewOpportunity(c.req.param("orderId"), access.actor.accountId);
    if (!opportunity) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("reputation.features.reviews.api.route.review.opportunity.not.found"),
          },
        },
        404,
      );
    }

    return c.json(opportunity);
  });

  app.get("/:id", async (c) => {
    const access = requireReviewAccess(c, "reputation.view");
    if (access.response) {
      return access.response;
    }

    const review = await services.getAccountReview(c.req.param("id"), access.actor.accountId);
    if (!review) {
      return c.json(
        { error: { code: "not_found", message: t("reputation.features.reviews.api.route.review.not.found") } },
        404,
      );
    }

    return c.json(review);
  });

  app.post("/", async (c) => {
    const access = requireReviewAccess(c, "reputation.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("reputation.features.reviews.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const rateLimited = rateLimitedAuthoring(access.actor.accountId);
    if (rateLimited) {
      return rateLimited;
    }

    const body = await readJsonFields(c);

    try {
      const result = await services.submitReview(
        {
          attemptId: typeof body.attemptId === "string" ? body.attemptId : "",
          orderId: String(body.orderId ?? ""),
          authorAccountId: access.actor.accountId,
          subjectAccountId: String(body.subjectAccountId ?? ""),
          rating: Number(body.rating ?? 0),
          feedback: typeof body.feedback === "string" ? body.feedback : null,
        },
        context,
      );
      return marketplaceReceiptResponse(
        c.json({ id: result.reviewId, version: result.version, status: "submitted" }, 201),
        result,
      );
    } catch (error) {
      return reviewErrorResponse(c, error);
    }
  });

  app.post("/:id/update", async (c) => {
    const access = requireReviewAccess(c, "reputation.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("reputation.features.reviews.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    const rateLimited = rateLimitedAuthoring(access.actor.accountId);
    if (rateLimited) {
      return rateLimited;
    }

    const body = await readJsonFields(c);

    try {
      const result = await services.updateReview(
        {
          reviewId: c.req.param("id"),
          authorAccountId: access.actor.accountId,
          rating: Number(body.rating ?? 0),
          feedback: typeof body.feedback === "string" ? body.feedback : null,
        },
        context,
      );
      return c.json({ id: result.reviewId, version: result.version, status: "updated" });
    } catch (error) {
      return reviewErrorResponse(c, error);
    }
  });

  app.post("/:id/withdraw", async (c) => {
    const access = requireReviewAccess(c, "reputation.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("reputation.features.reviews.api.route.authentication.context.missing.3"),
          },
        },
        401,
      );
    }

    try {
      const result = await services.withdrawReview(
        {
          reviewId: c.req.param("id"),
          authorAccountId: access.actor.accountId,
        },
        context,
      );
      return c.json({ id: result.reviewId, version: result.version, status: "withdrawn" });
    } catch (error) {
      return reviewErrorResponse(c, error);
    }
  });

  // Subject reply (m108): one threaded response, posted only by the
  // review's subject. The domain decider is the source of truth for "only
  // the subject" and "only once" -- this route just forwards the actor.
  app.post("/:id/reply", async (c) => {
    const access = requireReviewAccess(c, "reputation.manage");
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("reputation.features.reviews.api.route.authentication.context.missing.4"),
          },
        },
        401,
      );
    }

    const rateLimited = rateLimitedAuthoring(access.actor.accountId);
    if (rateLimited) {
      return rateLimited;
    }

    const body = await readJsonFields(c);

    try {
      const result = await services.submitReviewReply(
        {
          attemptId: typeof body.attemptId === "string" ? body.attemptId : "",
          reviewId: c.req.param("id"),
          subjectAccountId: access.actor.accountId,
          feedback: typeof body.feedback === "string" ? body.feedback : "",
        },
        context,
      );
      return marketplaceReceiptResponse(
        c.json({ id: result.reviewId, replyId: result.replyId, version: result.version, status: "submitted" }, 201),
        result,
      );
    } catch (error) {
      return reviewErrorResponse(c, error);
    }
  });

  return app;
}
