import { resolveActorFromSessionId } from "@chase-sets/auth/server";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import type { PricingApiEnv } from "../../../api";
import { createRepricingPolicyRoutes } from "./route";
import { createRepricingPolicyRuntime, type RepricingPolicyServices } from "./runtime";
import { DryRunRequiredError } from "./activation";
import { dryRunBody, dryRunContext } from "../../repricing-engine/tests/dry-run-fixture";
import {
  compilePresetBody,
  recognizeAuthoringIntent,
  repricingEditorDefaults,
  repricingPresetControls,
} from "../domain/authoring-intent";
import {
  createConfigurationPoolFixture,
  createMemoryRepricingConfigurationWriter,
  withMemoryConfigurationTransactions,
} from "../tests/configuration-fixture";
import { createRepricingConfigurationWriter } from "./configuration";
import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { reviseShippingTerms, shippingTerms } from "./shipping-terms";

async function fixture(durable?: ReturnType<typeof createConfigurationPoolFixture>) {
  const eventStore = withMemoryConfigurationTransactions(createInMemoryEventStore().eventStore);
  const db: PgQueryable = { query: async () => ({ rows: [] }) };
  const runtime = createRepricingPolicyRuntime({
    eventStore,
    db,
    configuration: durable
      ? createRepricingConfigurationWriter({ ...durable, eventStore })
      : createMemoryRepricingConfigurationWriter(eventStore),
    goalAdoptions: async () => [],
  });
  const created = await runtime.commandHandler({
    streamId: runtime.streamIdForPolicy("rpp_synthetic_7911"),
    context: dryRunContext,
    command: {
      ...dryRunBody,
      type: "CreateRepricingPolicy",
      policyId: "rpp_synthetic_7911",
      accountId: "acc_7910",
      name: "Synthetic",
      createdAt: "2026-01-01T00:00:00Z",
    },
  });
  const services: Parameters<typeof createRepricingPolicyRoutes>[0] = {
    ...runtime,
    getAccountRepricingPolicy: vi.fn<RepricingPolicyServices["getAccountRepricingPolicy"]>(
      async ({ accountId, policyId }) =>
        accountId === "acc_7910" && policyId === created.state.policyId
          ? {
              ...dryRunBody,
              excludedListingIds: [],
              policyId,
              sellerAccountId: accountId,
              name: "Synthetic",
              status: "active",
              createdAt: "2026-01-01",
              updatedAt: "2026-01-01",
            }
          : null,
    ),
    listAccountRepricingPolicies: vi.fn<RepricingPolicyServices["listAccountRepricingPolicies"]>(
      async ({ accountId }) =>
        accountId === "acc_7910"
          ? [
              {
                ...dryRunBody,
                excludedListingIds: [],
                policyId: "rpp_synthetic_7911",
                sellerAccountId: accountId,
                name: "Synthetic",
                status: "active",
                createdAt: "2026-01-01",
                updatedAt: "2026-01-01",
              },
            ]
          : [],
    ),
    getBudget: vi.fn(async (accountId, day) => ({ day, changesUsed: accountId === "acc_7910" ? 4 : 0 })),
    listCategories: vi.fn(async (accountId) => [
      {
        id: "category_synthetic",
        name: "Synthetic",
        status: "active",
        listingCount: accountId === "acc_7910" ? 2 : 0,
        path: ["Game"],
        label: "Game Synthetic",
      },
    ]),
    getAuthoringPrerequisites: vi.fn<RepricingPolicyServices["getAuthoringPrerequisites"]>(async (accountId) => {
      const facts = {
        listingCurrencyCodes: accountId === "acc_7910" ? ["CAD", "USD"] : [],
        hasCostBasis: accountId === "acc_7910",
      };
      return {
        ...facts,
        goalAdoption: [],
        presets: repricingPresetControls(),
        editorDefaults: repricingEditorDefaults(facts),
      };
    }),
    previewScope: vi.fn(async ({ accountId }) => ({
      matching: accountId === "acc_7910" ? 2 : 0,
      governed: accountId === "acc_7910" ? 2 : 0,
      shadowedBy: [],
      takenFrom: [],
    })),
    activateRepricingPolicy: vi.fn<Parameters<typeof createRepricingPolicyRoutes>[0]["activateRepricingPolicy"]>(
      async ({ accountId, dryRunId }) => {
        if (accountId !== "acc_7910" || dryRunId === "missing") return null;
        if (dryRunId !== "completed") throw new DryRunRequiredError();
        return {
          status: "applied",
          requestKey: "synthetic_create",
          requestedRevision: 1,
          installedRevision: 1,
          state: created.state,
        };
      },
    ),
  };
  function app(
    accountId = "acc_7910",
    permissions = ["pricing.view", "pricing.manage"],
    authenticated = true,
    resolvedActor?: NonNullable<Awaited<ReturnType<typeof resolveActorFromSessionId>>>,
  ) {
    const app = new Hono<PricingApiEnv>();
    app.use("*", async (c, next) => {
      if (authenticated) {
        c.set(
          "actor",
          resolvedActor ?? {
            sessionId: "ses_synthetic",
            tenantId: "tnt_identity",
            userId: "usr_synthetic",
            accountId,
            membershipId: "mbr_synthetic",
            roleKey: "owner",
            permissions,
          },
        );
        c.set("context", {
          ...dryRunContext,
          audit: { ...dryRunContext.audit, forAccountId: parseTypedId(accountId, "acc") },
        });
      }
      return next();
    });
    app.route("/policies", createRepricingPolicyRoutes(services));
    return app;
  }
  return { app, services, eventStore };
}
const post = (body: unknown = {}, requestKey?: string) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(requestKey && { "Idempotency-Key": requestKey }) },
  body: JSON.stringify(body),
});

describe("account policy controls", () => {
  it("keeps seller-specific bands, sample limits and unrelated guards when switching off", async () => {
    const { services } = await fixture();
    const loaded = await services.loadOwnedRepricingPolicy("rpp_synthetic_7911", "acc_7910");
    const first = loaded!.state.rules[0]!;
    const floor = { kind: "market-evidence-floor", percentOfEstimate: 75 } as const;
    const bands = {
      kind: "shipping-threshold-snap",
      thresholdsCents: [700, 4000],
      netCostCents: [-20, 105, 300],
      minimumSamples: 70,
      rangeBps: 500,
    } as const;
    const rule = { ...first, directive: { ...first.directive, guardrails: [floor, bands] } };
    const policy = { ...loaded!.state, rules: [first, rule] };
    expect(shippingTerms(policy, 9)[1]).toMatchObject({ multiple: true, enabled: true, ruleIndex: 1 });
    const edit = { revision: 9, ruleIndex: 1, enabled: false };
    const update = reviseShippingTerms(policy, edit);
    expect(update.rules[0]).toEqual(first);
    expect(update.rules[1]!.directive.guardrails).toEqual([floor, { ...bands, enabled: false }]);
    expect(() => reviseShippingTerms(policy, { ...edit, threshold: "5.00", costBelow: "0", costAbove: "1" })).toThrow();
    const custom = { ...bands, thresholdsCents: [500], netCostCents: [0, 50] };
    const single = { ...rule, directive: { ...rule.directive, guardrails: [floor, custom] } };
    const revised = reviseShippingTerms(
      { ...policy, rules: [first, single] },
      {
        ...edit,
        threshold: "7.00",
        costBelow: "0",
        costAbove: "1.06",
      },
    );
    expect(revised.rules[1]!.directive.guardrails).toEqual([
      floor,
      { ...custom, enabled: false, thresholdsCents: [700], netCostCents: [0, 106] },
    ]);
  });
  it("refuses orders mode with several thresholds on the full policy editor", async () => {
    const { app } = await fixture();
    const rule = dryRunBody.rules[0]!;
    const guard = {
      kind: "shipping-threshold-snap",
      costSource: "orders",
      thresholdsCents: [500, 600],
      netCostCents: [],
      minimumSamples: 20,
      rangeBps: 1000,
    };
    const revise = () =>
      app().request(
        "/policies/rpp_synthetic_7911/revise",
        post({
          ...dryRunBody,
          name: "Revised",
          rules: [{ ...rule, directive: { ...rule.directive, guardrails: [guard] } }],
        }),
      );
    const result = await revise();
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ error: { code: "validation_failed" } });
    guard.thresholdsCents = [500];
    expect((await revise()).status).toBe(200);
  });
  it("learns costs after a threshold-only edit, keeps missing evidence inert, and lets a seller override and restore it", async () => {
    const { app, services } = await fixture(createConfigurationPoolFixture());
    const api = app();
    const policy = "/policies/rpp_synthetic_7911";
    const path = policy + "/shipping-terms";
    const terms = { ruleIndex: 0, threshold: "5.00", enabled: true };
    const levels = Array.from({ length: 40 }, (_, index) => ({
      orderId: `ord_${index}`,
      subtotal: index < 20 ? 499 : 500,
      netCents: index < 20 ? -13 : 74,
      allocations: [{ sku: "not-in-response", netCents: 0 }],
    }));
    const samples = [
      { unitCents: 250, remainingCents: 100, units: 12 },
      { unitCents: 1001, remainingCents: 0, units: 40 },
    ];
    const spy = vi.spyOn(services, "shippingCoverage").mockImplementation(async (seller, currencies) => {
      expect(seller).toBe("acc_7910");
      expect(currencies).toEqual(["USD"]);
      return () => ({ eligibleOrders: 45, observations: levels, samples });
    });
    expect((await app("acc_other").request(policy)).status).toBe(404);
    // With no threshold yet, a step the seller's own orders show is suggested, with the averages
    // the saved rule would apply. The levels above are too few to find and confirm one.
    const unsure = await (await api.request(policy)).json();
    expect(unsure.shippingTerms[0]).not.toHaveProperty("suggestedThreshold");
    const many = Array.from({ length: 400 }, (_, index) => {
      const subtotal = 150 + Math.round((index * 1_350) / 399);
      return { orderId: `ord_many_${index}`, subtotal, netCents: subtotal < 500 ? -13 : 74, allocations: [] };
    });
    spy.mockImplementationOnce(async () => () => ({ eligibleOrders: 410, observations: many, samples }));
    const blank = await (await api.request(policy)).json();
    expect(blank.shippingTerms[0]).not.toHaveProperty("costSource");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(blank.shippingTerms[0]).toMatchObject({
      threshold: "",
      suggestedThreshold: "5.00",
      suggestedBelow: "-0.13",
      suggestedAbove: "0.74",
    });
    expect(blank.shippingTerms[0]).not.toHaveProperty("eligibleOrders");
    spy.mockRejectedValueOnce(new Error("private DB failure"));
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unsuggested = await api.request(policy);
    quiet.mockRestore();
    expect(unsuggested.status).toBe(200);
    expect((await unsuggested.json()).shippingTerms[0]).not.toHaveProperty("suggestedThreshold");
    expect((await api.request(path, post({ ...terms, revision: 1 }, "orders-first"))).status).toBe(200);
    expect((await (await api.request(policy)).json()).shippingTerms[0]).not.toHaveProperty("suggestedThreshold");
    spy.mockRejectedValueOnce(new Error("private DB failure"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = await api.request(policy);
    const warnings = [...warn.mock.calls];
    warn.mockRestore();
    expect(warnings).toEqual([["pricing.shipping-evidence.read-failed"]]);
    expect(failed.status).toBe(200);
    const readable = await failed.json();
    expect(readable).toMatchObject({ shippingTerms: [{ threshold: "5.00", evidenceUnavailable: true }] });
    expect(JSON.stringify(readable)).not.toContain("private DB failure");
    const detail = await (await api.request(policy)).json();
    expect(detail).toMatchObject({
      shippingTerms: [
        {
          costSource: "orders",
          nearbySalesNeeded: 8,
          nearbyMinimum: "2.50",
          nearbyMaximum: "10.00",
          observedBelow: "-0.13",
          observedAbove: "0.74",
          costBelow: "",
          costAbove: "",
          eligibleOrders: 45,
          observedOrders: 40,
          belowOrders: 20,
          aboveOrders: 20,
        },
      ],
    });
    expect(JSON.stringify(detail)).not.toContain("not-in-response");
    samples[0]!.units = 20;
    expect((await (await api.request(policy)).json()).shippingTerms[0]).not.toHaveProperty("nearbySalesNeeded");
    samples[0]!.units = 12;
    const last = levels.pop()!;
    const insufficient = await (await api.request(policy)).json();
    expect(insufficient.shippingTerms[0]).not.toHaveProperty("nearbySalesNeeded");
    expect(insufficient).toMatchObject({
      shippingTerms: [{ costSource: "waiting", observedAbove: null, observedBelow: null }],
    });
    expect((await api.request(path, post({ ...terms, revision: 2, costBelow: "-1.01" }, "incomplete"))).status).toBe(
      400,
    );
    expect(
      (await api.request(path, post({ ...terms, revision: 2, costBelow: "-1.01", costAbove: "2.00" }, "override")))
        .status,
    ).toBe(200);
    expect(await (await api.request(policy)).json()).toMatchObject({
      shippingTerms: [{ costSource: "manual", costBelow: "-1.01", costAbove: "2.00" }],
    });
    spy.mockRejectedValueOnce(new Error("read failed"));
    const manualWarning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manual = await (await api.request(policy)).json();
    manualWarning.mockRestore();
    expect(manual.shippingTerms[0]).toMatchObject({ costSource: "manual", evidenceUnavailable: false });
    expect((await api.request(path, post({ ...terms, revision: 3 }, "restore"))).status).toBe(200);
    expect(await (await api.request(policy)).json()).toMatchObject({
      shippingTerms: [{ costSource: "waiting", costBelow: "", costAbove: "" }],
    });
    levels.push(last);
    expect(
      (await api.request(path, post({ revision: 4, ruleIndex: 0, enabled: false }, "disable-orders"))).status,
    ).toBe(200);
    const disabled = (await (await api.request(policy)).json()).shippingTerms[0];
    expect(disabled).toMatchObject({ enabled: false, costSource: "orders", observedOrders: 40 });
    expect(disabled).not.toHaveProperty("nearbySalesNeeded");
  });
  it("revises only the seller's shipping terms and retains them across opt-out and reactivation", async () => {
    const { app, services } = await fixture(createConfigurationPoolFixture());
    const api = app();
    const policy = "/policies/rpp_synthetic_7911";
    const path = policy + "/shipping-terms";
    const terms = { revision: 1, ruleIndex: 0, enabled: true, threshold: "5.00", costBelow: "0.00", costAbove: "0.65" };
    expect(await (await api.request(policy)).json()).toMatchObject({
      shippingTerms: [{ enabled: true, threshold: "", currencyCode: "USD", revision: 1 }],
    });
    expect((await app("acc_other").request(path, post(terms))).status).toBe(404);
    expect((await app("acc_7910", ["pricing.view"]).request(path, post(terms))).status).toBe(403);
    for (const invalid of [
      { ruleIndex: 4 },
      { threshold: "0.01" },
      { costAbove: "1.019" },
      { costBelow: "" },
      { enabled: "yes" },
    ])
      expect((await api.request(path, post({ ...terms, ...invalid }))).status).toBe(400);
    const save = () => api.request(path, post(terms, "shipping-first"));
    expect((await save()).status).toBe(200);
    expect((await save()).status).toBe(200);
    expect((await api.request(path, post({ ...terms, costAbove: "2.00" }, "shipping-first"))).status).toBe(409);
    expect((await api.request(path, post({ ...terms, costAbove: "2.00" }, "shipping-stale"))).status).toBe(409);
    for (const [revision, enabled] of [
      [2, false],
      [3, true],
    ] as const) {
      const update = { revision, ruleIndex: 0, enabled };
      if (revision === 3) {
        expect((await api.request(path, post({ revision, ruleIndex: 0 }, "missing-choice"))).status).toBe(400);
        expect(await (await api.request(policy)).json()).toMatchObject({
          shippingTerms: [{ enabled: false, revision }],
        });
      }
      expect((await api.request(path, post(update, "shipping-" + revision))).status).toBe(200);
      expect(await (await api.request(policy)).json()).toMatchObject({
        shippingTerms: [{ ...terms, revision: revision + 1, enabled }],
      });
      const current = await services.loadOwnedRepricingPolicy("rpp_synthetic_7911", "acc_7910");
      expect(current?.state.rules[0]?.directive).toMatchObject({
        ...dryRunBody.rules[0]!.directive,
        guardrails: [
          {
            kind: "shipping-threshold-snap",
            enabled,
            thresholdsCents: [500],
            netCostCents: [0, 65],
            minimumSamples: 20,
            rangeBps: 1000,
          },
        ],
      });
    }
  });
  it("rejects a changed target under the original key even before the owned policy has a configuration head", async () => {
    const durable = createConfigurationPoolFixture();
    const { app, eventStore } = await fixture(durable);
    const api = app();
    const halt = () => api.request("/policies/halt", post({ engaged: true }, "synthetic-shared-key"));
    durable.control.pending = true;
    const accepted = await halt();
    expect(accepted.status).toBe(202);
    const receipt = await accepted.json();
    const conflict = await api.request("/policies/rpp_synthetic_7911/pause", post({}, "synthetic-shared-key"));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: { code: "concurrency_conflict" } });
    expect(durable.rows.size).toBe(1);
    expect([...durable.heads.keys()]).toEqual(["pricing.repricing-halt:acc_7910"]);
    expect((await eventStore.readAll()).map((event) => event.eventType)).toEqual(["pricing.repricing-policy.created"]);
    const replay = await halt();
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(receipt);
  });

  it("returns the original pending receipt for an installation timeout and retries it without accepting again", async () => {
    const durable = createConfigurationPoolFixture();
    const install = durable.epochs.installClosureInTransaction;
    const installFailure = vi
      .spyOn(durable.epochs, "installClosureInTransaction")
      .mockRejectedValueOnce(new ConfigurationEpochError("participation query timed out; closure remains pending"));
    const { app, eventStore, services } = await fixture(durable);
    const api = app();
    const halt = () => api.request("/policies/halt", post({ engaged: true }, "synthetic-timed-out"));
    const pending = await halt();
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({
      status: "accepted-pending",
      requestKey: "synthetic-timed-out",
      requestedRevision: 1,
    });
    expect(await services.getHaltConfigurationStatus("acc_7910")).toMatchObject({
      installedRevision: 0,
      installedState: { engaged: false },
    });
    expect((await eventStore.readAll()).map((event) => event.eventType)).toEqual(["pricing.repricing-policy.created"]);
    installFailure.mockRejectedValueOnce(new ConfigurationEpochError("corrupt source journal"));
    await expect(services.setHalt("acc_7910", true, dryRunContext, "synthetic-timed-out")).rejects.toThrow(
      "corrupt source journal",
    );
    installFailure.mockImplementation(install);
    const applied = await halt();
    expect(applied.status).toBe(200);
    const receipt = await applied.json();
    expect(receipt).toMatchObject({
      status: "applied",
      requestKey: "synthetic-timed-out",
      requestedRevision: 1,
      installedRevision: 1,
      state: { engaged: true },
    });
    expect(await (await halt()).json()).toEqual(receipt);
    expect(durable.rows.size).toBe(1);
    expect(
      (await eventStore.readAll()).filter((event) => event.eventType === "pricing.repricing-halt.engaged"),
    ).toHaveLength(1);
  });

  it("binds installed reads to the revision snapshot even when an earlier aggregate read is stale", async () => {
    const { app, services } = await fixture();
    const loaded = await services.loadOwnedRepricingPolicy("rpp_synthetic_7911", "acc_7910");
    const installedState = { ...loaded!.state, name: "Installed revision two" };
    const request = {
      status: "accepted-pending" as const,
      requestKey: "synthetic-newer-request",
      requestedRevision: 3,
    };
    vi.spyOn(services, "getPolicyConfigurationStatus").mockResolvedValue({
      installedRevision: 2,
      installedState,
      requestedRevision: 3,
      request,
    });
    vi.spyOn(services, "getHaltConfigurationStatus").mockResolvedValue({
      installedRevision: 2,
      installedState: { engaged: true, engagedAt: "2026-11-17T00:00:00Z", releasedAt: null },
      requestedRevision: 3,
      request,
    });
    expect(await (await app().request("/policies/rpp_synthetic_7911")).json()).toMatchObject({
      name: installedState.name,
      configuration: { installedRevision: 2, request },
    });
    expect(await (await app().request("/policies")).json()).toMatchObject([{ name: installedState.name }]);
    expect(await (await app().request("/policies/halt")).json()).toMatchObject({
      engaged: true,
      configuration: { installedRevision: 2, request },
    });
  });
  it.each(["accepted-pending", "superseded-by-revision"] as const)(
    "returns typed %s from every write without changing installed reads",
    async (status) => {
      const { app, services } = await fixture();
      const receipt = {
        requestKey: "synthetic-http-key",
        requestedRevision: 2,
        ...(status === "superseded-by-revision" ? { status, replacingRevision: 3 } : { status }),
      };
      vi.spyOn(services, "setHalt").mockResolvedValue(receipt);
      vi.spyOn(services, "executeOwnedRepricingPolicy").mockResolvedValue(receipt);
      vi.mocked(services.activateRepricingPolicy).mockResolvedValue(receipt);
      for (const [path, body] of [
        ["", { dryRunId: "completed", name: "Requested" }],
        ["/halt", { engaged: true }],
        ["/rpp_synthetic_7911/revise", { ...dryRunBody, name: "Requested" }],
        ["/rpp_synthetic_7911/pause", {}],
        ["/rpp_synthetic_7911/resume", {}],
        ["/rpp_synthetic_7911/delete", {}],
      ] as const) {
        const response = await app().request(`/policies${path}`, {
          ...post(body),
          headers: { "Content-Type": "application/json", "Idempotency-Key": receipt.requestKey },
        });
        expect(response.status).toBe(status === "accepted-pending" ? 202 : 409);
        expect(await response.json()).toEqual(receipt);
      }
      const read = await app().request("/policies/rpp_synthetic_7911");
      expect(await read.json()).toMatchObject({
        name: "Synthetic",
        status: "active",
        configuration: { installedRevision: 1 },
      });
      expect(await (await app().request("/policies/halt")).json()).toMatchObject({ engaged: false });
      expect(services.setHalt).toHaveBeenCalledWith("acc_7910", true, expect.anything(), receipt.requestKey);
    },
  );
  it("authoring prerequisites resolve before policy IDs, are actor-only and reject selectors before reading", async () => {
    const { app, services } = await fixture();
    expect(await (await app().request("/policies/authoring-prerequisites")).json()).toMatchObject({
      listingCurrencyCodes: ["CAD", "USD"],
      hasCostBasis: true,
      goalAdoption: [],
    });
    expect(await (await app("acc_b").request("/policies/authoring-prerequisites")).json()).toMatchObject({
      listingCurrencyCodes: [],
      hasCostBasis: false,
      goalAdoption: [],
    });
    expect(services.getAuthoringPrerequisites).toHaveBeenNthCalledWith(1, "acc_7910");
    expect(services.getAccountRepricingPolicy).not.toHaveBeenCalled();
    vi.mocked(services.getAuthoringPrerequisites).mockClear();
    for (const query of ["accountId=acc_b", "sellerAccountId=acc_b", "scope=all-listings", "unknown="]) {
      const response = await app().request(`/policies/authoring-prerequisites?${query}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "validation_failed" } });
    }
    expect((await app("acc_7910", [], false).request("/policies/authoring-prerequisites")).status).toBe(401);
    expect((await app("acc_7910", ["pricing.manage"]).request("/policies/authoring-prerequisites")).status).toBe(403);
    expect(services.getAuthoringPrerequisites).not.toHaveBeenCalled();
    expect((await app("acc_7910", ["pricing.view"]).request("/policies/authoring-prerequisites")).status).toBe(200);
  });
  it("compiles a preset's controls into the body every client previews and saves", async () => {
    const { app, services } = await fixture();
    const controls = {
      preset: "slow-stock",
      knob: 12,
      ageDays: 60,
      name: "Slow",
      currencyCode: "USD",
      floor: { mode: "cost-basis-plus-margin", marginPercent: 10, absoluteFallbackAmount: "" },
      scope: { kind: "catalog-filter", categoryIds: [] },
    } as const;
    const response = await app().request("/policies/presets/compile", post(controls));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual(compilePresetBody(controls));
    expect(body.rules[0].conditions).toEqual([{ type: "listing-age-at-least", days: 60 }]);
    expect(recognizeAuthoringIntent(body)?.source).toEqual({
      kind: "preset",
      preset: "slow-stock",
      knob: 12,
      ageDays: 60,
    });
    const beat = await app().request(
      "/policies/presets/compile",
      post({ ...controls, preset: "beat-lowest", knob: 2, ageDays: undefined }),
    );
    expect((await beat.json()).authoringIntent.source).toEqual({
      kind: "preset",
      preset: "beat-lowest",
      knob: 2,
      ageDays: 45,
    });

    for (const refused of [
      { ...controls, preset: "unknown" },
      { ...controls, knob: 31 },
      { ...controls, knob: "12" },
      { ...controls, ageDays: 13 },
      { ...controls, ageDays: 60.5 },
      { ...controls, preset: "premium" },
      { ...controls, name: undefined },
      { ...controls, floor: { mode: "percent" } },
      { ...controls, scope: { kind: "listing-set" } },
      [],
    ]) {
      const answer = await app().request("/policies/presets/compile", post(refused));
      expect(answer.status, JSON.stringify(refused)).toBe(400);
      expect(await answer.json()).toEqual({ error: { code: "validation_failed" } });
    }
    expect((await app("acc_7910", ["pricing.view"]).request("/policies/presets/compile", post(controls))).status).toBe(
      403,
    );
    expect((await app("acc_7910", [], false).request("/policies/presets/compile", post(controls))).status).toBe(401);
    expect(services.getAccountRepricingPolicy).not.toHaveBeenCalled();
  });
  it("domain validation details retain the exact intentional rejection and sanitize malformed commands", async () => {
    const { app } = await fixture();
    const path = "/policies/rpp_synthetic_7911/revise";
    const response = await app().request(path, post({ ...dryRunBody, name: "Revised", rules: [] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Invalid policy command.",
        details: [{ message: "A repricing policy must define at least one rule." }],
      },
    });
    const malformed = await app().request(path, post({ name: null }));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: { code: "validation_failed" } });
    const invalidFloor = await app().request(
      path,
      post({
        ...dryRunBody,
        name: "Revised",
        rules: dryRunBody.rules.map((rule) => ({
          ...rule,
          directive: { ...rule.directive, floor: { mode: "absolute", amount: "0" } },
        })),
      }),
    );
    expect(await invalidFloor.json()).toEqual({
      error: {
        code: "validation_failed",
        message: "Invalid policy command.",
        details: [{ message: "Floor amount must be greater than zero." }],
      },
    });
    const unhandled = await app().request(
      path,
      post({ ...dryRunBody, name: "Revised", scope: { kind: "internal-sentinel" } }),
    );
    expect(await unhandled.json()).toEqual({ error: { code: "validation_failed" } });
    const syntax = await app().request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{internal-sentinel",
    });
    expect(await syntax.json()).toEqual({ error: { code: "validation_failed" } });
  });
  it.each(["owner", "manager", "fulfillment", "viewer", "platform-admin"])(
    "uses resolved pricing presets: %s",
    async (roleKey) => {
      for (const verified of [true, false]) {
        const actor = await resolvePricingActor(roleKey, verified, "acc_7910");
        const { app, services, eventStore } = await fixture();
        const api = app(actor.accountId, [], true, actor);
        expect((await api.request("/policies")).status).toBe(roleKey === "platform-admin" ? 403 : 200);
        const canManage = verified && ["owner", "manager"].includes(roleKey);
        const before = await eventStore.readAll();
        for (const [path, body] of [
          ["/scope-preview", dryRunBody],
          ["", { dryRunId: "completed", name: "Synthetic" }],
          ["/rpp_synthetic_7911/revise", { ...dryRunBody, name: "Revised" }],
          ["/rpp_synthetic_7911/pause", {}],
          ["/rpp_synthetic_7911/resume", {}],
          ["/rpp_synthetic_7911/delete", {}],
        ] as const) {
          expect((await api.request("/policies" + path, post(body))).status, path).toBe(
            canManage ? (path === "" ? 201 : 200) : 403,
          );
        }
        if (!canManage) {
          expect(await eventStore.readAll()).toEqual(before);
          expect(services.previewScope).not.toHaveBeenCalled();
          expect(services.activateRepricingPolicy).not.toHaveBeenCalled();
        }
      }
    },
  );
  it.each(["", "/revise", "/pause", "/resume", "/delete"])(
    "foreign and absent policy ids share 404: %s",
    async (suffix) => {
      const { app, eventStore } = await fixture();
      const request = suffix ? post({ ...dryRunBody, name: "Revised" }) : undefined;
      const before = await eventStore.readAll();
      const foreign = await app("acc_b").request("/policies/rpp_synthetic_7911" + suffix, request);
      const missing = await app().request("/policies/rpp_missing" + suffix, request);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
      expect(await eventStore.readAll()).toEqual(before);
      expect((await app().request("/policies/rpp_synthetic_7911" + suffix, request)).status).toBe(200);
    },
  );
  it("owns commands from the aggregate before projection catchup and leaves revise/resume ungated", async () => {
    const { app, services } = await fixture();
    vi.mocked(services.getAccountRepricingPolicy).mockResolvedValue(null);
    for (const [action, body] of [
      ["pause", {}],
      ["resume", {}],
      ["revise", { ...dryRunBody, name: "Revised" }],
      ["delete", {}],
    ] as const) {
      const response = await app().request(`/policies/rpp_synthetic_7911/${action}`, post(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "applied",
        state: { policyId: "rpp_synthetic_7911", accountId: "acc_7910" },
      });
    }
    expect(services.getAccountRepricingPolicy).not.toHaveBeenCalled();
    expect(services.activateRepricingPolicy).not.toHaveBeenCalled();
  });
  it("self-scoped list, halt, budget, categories and preview isolate accounts rather than claiming foreign-id 404", async () => {
    const { app, services } = await fixture();
    expect(await (await app().request("/policies")).json()).toEqual([expect.objectContaining({ changesUsedToday: 4 })]);
    expect(await (await app("acc_b").request("/policies")).json()).toEqual([]);
    expect((await app().request("/policies/halt", post({ engaged: true }))).status).toBe(200);
    expect(await (await app().request("/policies/halt")).json()).toMatchObject({ engaged: true });
    expect(await (await app("acc_b").request("/policies/halt")).json()).toMatchObject({ engaged: false });
    expect((await app("acc_b").request("/policies/halt", post({ engaged: false }))).status).toBe(200);
    for (const accountId of ["acc_7910", "acc_b"]) {
      const owner = accountId === "acc_7910";
      expect(await (await app(accountId).request("/policies/budget?day=2026-09-14")).json()).toEqual({
        day: "2026-09-14",
        changesUsed: owner ? 4 : 0,
      });
      expect(await (await app(accountId).request("/policies/categories")).json()).toEqual([
        expect.objectContaining({ listingCount: owner ? 2 : 0, path: ["Game"], label: "Game Synthetic" }),
      ]);
      expect(
        await (
          await app(accountId).request(
            "/policies/scope-preview",
            post({ scope: { kind: "all-listings" }, accountId: "acc_foreign" }),
          )
        ).json(),
      ).toMatchObject({ matching: owner ? 2 : 0 });
      expect(services.previewScope).toHaveBeenLastCalledWith({ scope: { kind: "all-listings" }, accountId });
    }
    for (const id of ["rpp_synthetic_7911", "missing"]) {
      expect(
        (
          await app("acc_b").request(
            "/policies/scope-preview",
            post({ scope: { kind: "all-listings" }, replacingPolicyId: id }),
          )
        ).status,
      ).toBe(404);
    }
  });
  it("accepts only the settled create shape and translates missing, foreign, and invalid dry runs", async () => {
    const { app } = await fixture();
    expect((await app().request("/policies", post({ name: "Synthetic" }))).status).toBe(409);
    for (const id of ["invalid", "failed", "cancelled", "consumed", "mismatched"]) {
      expect((await app().request("/policies", post({ name: "Synthetic", dryRunId: id }))).status).toBe(409);
    }
    expect((await app().request("/policies", post({ name: "Synthetic", dryRunId: "missing" }))).status).toBe(404);
    expect((await app("acc_b").request("/policies", post({ name: "Synthetic", dryRunId: "completed" }))).status).toBe(
      404,
    );
    const created = await app().request("/policies", post({ name: "Synthetic", dryRunId: "completed" }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      status: "applied",
      state: { status: "active", accountId: "acc_7910" },
    });
  });
  it("enforces pricing.view for reads and pricing.manage for writes", async () => {
    const { app } = await fixture();
    expect((await app("acc_7910", [], false).request("/policies")).status).toBe(401);
    for (const path of ["", "/halt", "/budget", "/categories", "/rpp_synthetic_7911"]) {
      expect((await app("acc_7910", ["pricing.manage"]).request("/policies" + path)).status).toBe(403);
    }
    for (const path of [
      "",
      "/halt",
      "/scope-preview",
      "/rpp_synthetic_7911/revise",
      "/rpp_synthetic_7911/pause",
      "/rpp_synthetic_7911/resume",
      "/rpp_synthetic_7911/delete",
    ]) {
      expect((await app("acc_7910", ["pricing.view"]).request("/policies" + path, post())).status).toBe(403);
    }
  });
});

async function resolvePricingActor(roleKey: string, verified = true, accountId = "acc_synthetic_pricing") {
  const services = {
    sessions: {
      readAuthenticatedSession: vi.fn(async () => ({
        state: {
          id: "ses_synthetic_pricing",
          userId: "usr_synthetic_pricing",
          accountId,
          availableAccountIds: [accountId],
          authenticationMethod: "password",
          status: "active",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
        authenticatedAt: "2026-09-01T00:00:00.000Z",
      })),
      getSession: vi.fn(async () => null),
    },
    identity: {
      getActiveMembershipForUserAccount: vi.fn(async () => ({
        membership_id: "mbr_synthetic_pricing",
        user_id: "usr_synthetic_pricing",
        account_id: accountId,
        role_key: roleKey,
        role_permissions: [],
        status: "active",
      })),
      getUser: vi.fn(async () => ({
        primary_email: "synthetic-pricing@example.test",
        contact_methods: [
          {
            type: "email",
            value: "synthetic-pricing@example.test",
            verifiedAt: verified ? "2026-09-01T00:00:00.000Z" : null,
          },
        ],
        social_login_links: [],
      })),
    },
  } as unknown as Parameters<typeof resolveActorFromSessionId>[0];
  const actor = await resolveActorFromSessionId(services, "ses_synthetic_pricing");
  expect(actor).not.toBeNull();
  return actor!;
}
