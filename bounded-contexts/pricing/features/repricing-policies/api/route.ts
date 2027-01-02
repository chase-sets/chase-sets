import { Hono, type Handler } from "hono";
import { validationFailedResponse } from "@chase-sets/http/responses";
import type { PricingApiEnv } from "../../../api";
import { PolicyControlValidationError, type RepricingPolicyServices } from "./runtime";
import { DryRunRequiredError, type RepricingPolicyActivationServices } from "./activation";
import {
  RepricingPolicyValidationError,
  type RepricingPolicyCommand,
  type ReviseRepricingPolicyCommand,
} from "../domain/domain";
import type { RepricingScopePreviewInput } from "../read-model/controls";
import {
  compilePresetBody,
  repricingPresetAgeDays,
  repricingPresetKnobs,
  type RepricingPreset,
} from "../domain/authoring-intent";
import type { RepricingFloor, RepricingPolicyScope } from "../domain/domain";
import { RepricingConfigurationConflict, UnstorableRepricingChange } from "./configuration";
import { canonicalJson } from "../../repricing-engine/api/dry-run";
import { reviseShippingTerms, shippingCurrencies, shippingEdit, shippingTerms } from "./shipping-terms";

export function createRepricingPolicyRoutes(
  services: Omit<RepricingPolicyServices, "commandHandler"> & RepricingPolicyActivationServices,
) {
  const app = new Hono<PricingApiEnv>();
  app.onError((error, c) => {
    if (error instanceof RepricingConfigurationConflict)
      return c.json({ error: { code: "concurrency_conflict" } }, 409);
    if (error instanceof PolicyControlValidationError && error.cause instanceof RepricingPolicyValidationError)
      return c.json(validationFailedResponse("Invalid policy command.", [{ message: error.cause.message }]), 400);
    if (error instanceof UnstorableRepricingChange)
      return c.json(validationFailedResponse("Invalid policy command.", [{ message: error.message }]), 400);
    if (error instanceof SyntaxError || error instanceof PolicyControlValidationError)
      return c.json({ error: { code: "validation_failed" } }, 400);
    throw error;
  });
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    const permission = c.req.method === "POST" ? "pricing.manage" : "pricing.view";
    if (!actor.permissions.includes(permission)) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    return next();
  });
  app.get("/", async (c) => {
    const accountId = c.get("actor")!.accountId;
    const policies = await services.listAccountRepricingPolicies({ accountId });
    const budget = await services.getBudget(accountId, new Date().toISOString().slice(0, 10));
    const loaded = await Promise.all(
      policies.map(({ policyId }) => services.loadOwnedRepricingPolicy(policyId, accountId)),
    );
    const states = loaded.flatMap((policy) => (policy ? [policy.state] : []));
    return c.json(
      await Promise.all(
        states.map(async (state) => {
          const configuration = await services.getPolicyConfigurationStatus(accountId, state.policyId!);
          return { ...(configuration.installedState ?? state), changesUsedToday: budget.changesUsed, configuration };
        }),
      ),
    );
  });
  app.get("/halt", async (c) => {
    const accountId = c.get("actor")!.accountId;
    const configuration = await services.getHaltConfigurationStatus(accountId);
    return c.json({ ...configuration.installedState, configuration });
  });
  app.get("/configuration-requests", async (c) =>
    c.json(await services.listConfigurationRequests(c.get("actor")!.accountId)),
  );
  app.post("/halt", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    const body = await c.req.json<{ engaged: boolean }>();
    if (typeof body?.engaged !== "boolean") return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await services.setHalt(
      c.get("actor")!.accountId,
      body.engaged,
      context,
      c.req.header("Idempotency-Key"),
    );
    return c.json(result, result.status === "accepted-pending" ? 202 : result.status === "applied" ? 200 : 409);
  });
  app.get("/budget", async (c) => {
    const day = c.req.query("day") ?? new Date().toISOString().slice(0, 10);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    return c.json(await services.getBudget(c.get("actor")!.accountId, day));
  });
  app.get("/categories", async (c) => c.json(await services.listCategories(c.get("actor")!.accountId)));
  app.get("/authoring-prerequisites", async (c) => {
    if (new URL(c.req.url).searchParams.size > 0) return c.json({ error: { code: "validation_failed" } }, 400);
    return c.json(await services.getAuthoringPrerequisites(c.get("actor")!.accountId));
  });
  app.post("/presets/compile", async (c) => {
    const input = presetInput(await c.req.json<unknown>());
    return input ? c.json(compilePresetBody(input)) : c.json({ error: { code: "validation_failed" } }, 400);
  });
  app.post("/scope-preview", async (c) => {
    const accountId = c.get("actor")!.accountId;
    const body = await c.req.json<Omit<RepricingScopePreviewInput, "accountId">>();
    if (!body || (body.replacingPolicyId !== undefined && typeof body.replacingPolicyId !== "string"))
      return c.json({ error: { code: "validation_failed" } }, 400);
    if (
      body.replacingPolicyId !== undefined &&
      !(await services.loadOwnedRepricingPolicy(body.replacingPolicyId, accountId))
    )
      return c.json({ error: { code: "not_found" } }, 404);
    if (!validScope(body.scope) || (body.excludedListingIds !== undefined && !idList(body.excludedListingIds)))
      return c.json({ error: { code: "validation_failed" } }, 400);
    return c.json(await services.previewScope({ ...body, accountId }));
  });
  app.post("/", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    const body = await c.req.json<{ dryRunId?: string; name: string }>();
    if (typeof body?.dryRunId !== "string" || !body.dryRunId)
      return c.json({ error: { code: "dry_run_required" } }, 409);
    if (typeof body.name !== "string" || !body.name.trim())
      return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      const state = await services.activateRepricingPolicy(
        {
          accountId: c.get("actor")!.accountId,
          dryRunId: body.dryRunId,
          name: body.name,
          requestKey: c.req.header("Idempotency-Key"),
        },
        context,
      );
      return state
        ? c.json(state, state.status === "accepted-pending" ? 202 : state.status === "applied" ? 201 : 409)
        : c.json({ error: { code: "not_found" } }, 404);
    } catch (error) {
      if (error instanceof DryRunRequiredError) return c.json({ error: { code: "dry_run_required" } }, 409);
      throw error;
    }
  });
  app.get("/:policyId", async (c) => {
    const accountId = c.get("actor")!.accountId;
    const policyId = c.req.param("policyId");
    if (!(await services.getAccountRepricingPolicy({ accountId, policyId })))
      return c.json({ error: { code: "not_found" } }, 404);
    const loaded = await services.loadOwnedRepricingPolicy(policyId, accountId);
    if (!loaded) return c.json({ error: { code: "not_found" } }, 404);
    const configuration = await services.getPolicyConfigurationStatus(accountId, policyId);
    const policy = configuration.installedState ?? loaded.state;
    const currencies = shippingCurrencies(policy);
    const coverage = currencies.length
      ? await services.shippingCoverage(accountId, currencies).catch(() => {
          console.warn("pricing.shipping-evidence.read-failed");
          return undefined;
        })
      : undefined;
    return c.json({
      ...policy,
      configuration,
      shippingTerms: shippingTerms(
        policy,
        configuration.installedRevision,
        coverage ? (currency) => coverage(accountId, currency) : undefined,
      ),
    });
  });
  app.post("/:policyId/shipping-terms", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    const policyId = c.req.param("policyId");
    const accountId = c.get("actor")!.accountId;
    const loaded = await services.loadOwnedRepricingPolicy(policyId, accountId);
    if (!loaded) return c.json({ error: { code: "not_found" } }, 404);
    const edit = shippingEdit.safeParse(await c.req.json());
    if (!edit.success) throw new PolicyControlValidationError();
    const state = await services.executeOwnedRepricingPolicy({
      policyId,
      accountId,
      context,
      requestKey: c.req.header("Idempotency-Key"),
      requestFingerprint: canonicalJson({ policyId, shippingTerms: edit.data }),
      expectedInstalledRevision: edit.data.revision,
      command: reviseShippingTerms(loaded.state, edit.data),
    });
    return state
      ? c.json(state, state.status === "accepted-pending" ? 202 : state.status === "applied" ? 200 : 409)
      : c.json({ error: { code: "not_found" } }, 404);
  });
  app.post("/:policyId/revise", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    const policyId = c.req.param("policyId");
    const accountId = c.get("actor")!.accountId;
    if (!(await services.loadOwnedRepricingPolicy(policyId, accountId)))
      return c.json({ error: { code: "not_found" } }, 404);
    const body = await c.req.json<Omit<ReviseRepricingPolicyCommand, "type" | "revisedAt">>();
    const state = await services.executeOwnedRepricingPolicy({
      policyId,
      accountId,
      context,
      requestKey: c.req.header("Idempotency-Key"),
      command: { ...body, type: "ReviseRepricingPolicy", revisedAt: new Date().toISOString() },
    });
    return state
      ? c.json(state, state.status === "accepted-pending" ? 202 : state.status === "applied" ? 200 : 409)
      : c.json({ error: { code: "not_found" } }, 404);
  });
  const lifecycle =
    (action: "pause" | "resume" | "delete"): Handler<PricingApiEnv, `/:policyId/${"pause" | "resume" | "delete"}`> =>
    async (c) => {
      const context = c.get("context");
      if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
      const now = new Date().toISOString();
      const command: Exclude<RepricingPolicyCommand, { type: "CreateRepricingPolicy" }> =
        action === "pause"
          ? { type: "PauseRepricingPolicy", pausedAt: now }
          : action === "resume"
            ? { type: "ResumeRepricingPolicy", resumedAt: now }
            : { type: "DeleteRepricingPolicy", deletedAt: now };
      const state = await services.executeOwnedRepricingPolicy({
        policyId: c.req.param("policyId"),
        accountId: c.get("actor")!.accountId,
        context,
        requestKey: c.req.header("Idempotency-Key"),
        command,
      });
      return state
        ? c.json(state, state.status === "accepted-pending" ? 202 : state.status === "applied" ? 200 : 409)
        : c.json({ error: { code: "not_found" } }, 404);
    };
  app.post("/:policyId/pause", lifecycle("pause"));
  app.post("/:policyId/resume", lifecycle("resume"));
  app.post("/:policyId/delete", lifecycle("delete"));
  return app;
}

/**
 * A preset's controls as an editor holds them. The amounts, currency and scope
 * are checked when the compiled body is previewed or saved, so a half-written
 * policy still compiles.
 */
function presetInput(value: unknown): Parameters<typeof compilePresetBody>[0] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { preset, knob, ageDays, notBelowLowPrice, name, currencyCode, floor, scope } = value as Record<string, unknown>;
  if (typeof preset !== "string" || !Object.hasOwn(repricingPresetKnobs, preset)) return null;
  const range = repricingPresetKnobs[preset as RepricingPreset];
  if (typeof knob !== "number" || !Number.isFinite(knob) || knob < range.min || knob > range.max) return null;
  if (
    ageDays !== undefined &&
    (preset !== "slow-stock" ||
      !Number.isInteger(ageDays) ||
      (ageDays as number) < repricingPresetAgeDays.min ||
      (ageDays as number) > repricingPresetAgeDays.max)
  )
    return null;
  if (notBelowLowPrice !== undefined && (preset !== "follow-tcgplayer" || typeof notBelowLowPrice !== "boolean"))
    return null;
  if (typeof name !== "string" || typeof currencyCode !== "string") return null;
  const floorMode = (floor as { mode?: unknown } | null)?.mode;
  if (!floor || typeof floor !== "object" || (floorMode !== "absolute" && floorMode !== "cost-basis-plus-margin"))
    return null;
  const kind = (scope as { kind?: unknown } | null)?.kind;
  const ids = (scope as { categoryIds?: unknown; listingIds?: unknown } | null) ?? {};
  if (
    !(
      kind === "all-listings" ||
      (kind === "catalog-filter" && Array.isArray(ids.categoryIds)) ||
      (kind === "listing-set" && Array.isArray(ids.listingIds))
    )
  )
    return null;
  return {
    preset: preset as RepricingPreset,
    knob,
    ...(ageDays === undefined ? {} : { ageDays: ageDays as number }),
    ...(notBelowLowPrice === true ? { notBelowLowPrice: true as const } : {}),
    name,
    currencyCode,
    floor: floor as RepricingFloor,
    scope: scope as RepricingPolicyScope,
  };
}

function idList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim().length > 0);
}
function validScope(scope: RepricingScopePreviewInput["scope"]): boolean {
  return (
    scope?.kind === "all-listings" ||
    (scope?.kind === "catalog-filter" && idList(scope.categoryIds) && scope.categoryIds.length > 0) ||
    (scope?.kind === "listing-set" && idList(scope.listingIds) && scope.listingIds.length > 0)
  );
}
