// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createRepricingPolicyRuntime } from "../api/runtime";
import {
  createMemoryRepricingConfigurationWriter,
  withMemoryConfigurationTransactions,
} from "../tests/configuration-fixture";
import { createRepricingPolicyRoutes } from "../api/route";
import {
  bindAuthoringIntent,
  bindGoalAuthoringIntent,
  compilePresetBody,
  repricingEditorDefaults,
  repricingPresetControls,
} from "../domain/authoring-intent";
import { resolvePricingGoal, type RepricingPolicyState } from "../domain/domain";
import { subscribeDurableJobStatus } from "@chase-sets/platform-runtime/durable-job-web";
import { createPricingApiClient, PricingApiError } from "../../../support/request-support/api-client";
import type { PricingApiEnv } from "../../../api";
import { createRepricingDryRunRoutes } from "../../repricing-engine/api/dry-run-route";
import { validateRepricingDryRunBody, type RepricingDryRun } from "../../repricing-engine/api/dry-run";
import { dryRunBody, dryRunContext } from "../../repricing-engine/tests/dry-run-fixture";
import { PolicyEditorDrawer } from "./policy-editor-drawer";

vi.mock("@chase-sets/platform-runtime/durable-job-web", () => ({
  subscribeDurableJobStatus: vi.fn(() => ({ close: vi.fn(), current: () => null })),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
const body = { ...dryRunBody, name: "Synthetic policy" };
const completed: RepricingDryRun = {
  dryRunId: "synthetic-run",
  body: dryRunBody,
  bodyHash: "server-body-hash",
  replacingPolicyId: null,
  status: "completed",
  requestedAt: "2026-09-27T00:00:00Z",
  completedAt: "2026-09-27T00:00:01Z",
  consumedAt: null,
  cursor: null,
  updatedAt: "2026-09-27T00:00:01Z",
  summary: {
    listingsEvaluated: 1,
    outcomes: { changed: 1 },
    flags: {},
    skipReasons: {},
    deltaBuckets: { "0": 1 },
    withinTolerance: 0,
  },
};
type EditorApi = NonNullable<Parameters<typeof PolicyEditorDrawer>[0]["api"]>;
function apiFixture(): EditorApi {
  return {
    getRepricingAuthoringPrerequisites: vi.fn<EditorApi["getRepricingAuthoringPrerequisites"]>(async () => ({
      listingCurrencyCodes: ["CAD"],
      hasCostBasis: false,
      presets: repricingPresetControls(),
      editorDefaults: repricingEditorDefaults({ listingCurrencyCodes: ["CAD"], hasCostBasis: false }),
      goalAdoption: [
        {
          goalId: "fixed-percentile",
          goalVersion: 1,
          lifecycle: "selectable",
          incumbentVersion: null,
          selectable: true,
          promotable: false,
          reason: null,
        },
      ],
    })),
    listRepricingCategories: vi.fn(async () => [
      {
        id: "cat_synthetic",
        name: "Trading cards",
        status: "active",
        listingCount: 1,
        path: [],
        label: "Trading cards",
      },
    ]),
    previewRepricingScope: vi.fn(async () => ({ matching: 1, governed: 1, shadowedBy: [], takenFrom: [] })),
    startRepricingDryRun: vi.fn(async () => completed),
    getRepricingDryRun: vi.fn(async () => completed),
    listRepricingDryRunTraces: vi.fn(async () => []),
  };
}
async function choose(label: string, option: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
  expect(screen.getByRole("combobox", { name: label }).textContent).toContain(option);
}
function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
}

describe("policy editor prerequisites and gates", () => {
  it.each(["track-market", "slow-stock", "goal"] as const)(
    "saves, reloads, revises and previews %s with simple controls through the real API client",
    async (kind) => {
      const compiled = compilePresetBody({
        preset: kind === "goal" ? "track-market" : kind,
        name: "Saved simple",
        currencyCode: "USD",
        floor: { mode: "absolute", amount: "4.00" },
        knob: 12,
        ageDays: 60,
        scope: { kind: "all-listings" },
      });
      const authored =
        kind === "goal"
          ? bindGoalAuthoringIntent(
              {
                ...compiled,
                rules: [
                  {
                    ...compiled.rules[0]!,
                    directive: {
                      ...compiled.rules[0]!.directive,
                      anchorChain: [
                        {
                          source: "curve-objective" as const,
                          goalId: "fixed-percentile",
                          goalVersion: 1,
                          parameters: { percentile: 65 },
                        },
                      ],
                    },
                  },
                ],
              },
              resolvePricingGoal,
            )
          : compiled;
      const { eventStore } = createInMemoryEventStore();
      const runtime = createRepricingPolicyRuntime({
        configuration: createMemoryRepricingConfigurationWriter(eventStore),
        eventStore: withMemoryConfigurationTransactions(eventStore),
        db: { query: async () => ({ rows: [] }) },
        goalAdoptions: async () => [],
      });
      let previewBody = validateRepricingDryRunBody(authored, "acc_7910");
      const previewed: (typeof previewBody)[] = [];
      const record = {
        ...compiled,
        policyId: "rpp_8340",
        sellerAccountId: "acc_7910",
        status: "active" as const,
        createdAt: "2026-10-28",
        updatedAt: "2026-10-28",
      };
      const app = new Hono<PricingApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_synthetic",
          tenantId: "tnt_identity",
          userId: "usr_synthetic",
          accountId: "acc_7910",
          membershipId: "mbr_synthetic",
          roleKey: "owner",
          permissions: ["pricing.view", "pricing.manage"],
        });
        c.set("context", dryRunContext);
        return next();
      });
      app.route(
        "/account/repricing-policies/dry-runs",
        createRepricingDryRunRoutes({
          enqueueDryRun: async (input) => {
            previewBody = validateRepricingDryRunBody(input.body, input.sellerAccountId);
            previewed.push(previewBody);
            return { ...completed, body: previewBody };
          },
          getDryRun: async () => ({ ...completed, body: previewBody }),
          listDryRuns: async () => [],
          listDryRunTraces: async () => [],
          listDryRunEvents: async () => [],
          waitForDryRunEvents: async () => undefined,
        }),
      );
      app.route(
        "/account/repricing-policies",
        createRepricingPolicyRoutes({
          ...runtime,
          getAccountRepricingPolicy: async ({ accountId }) => (accountId === "acc_7910" ? record : null),
          activateRepricingPolicy: async ({ name }, context) => ({
            status: "applied",
            requestKey: "synthetic_activate",
            requestedRevision: 1,
            installedRevision: 1,
            state: (
              await runtime.commandHandler({
                streamId: runtime.streamIdForPolicy("rpp_8340"),
                context,
                command: {
                  ...previewBody,
                  type: "CreateRepricingPolicy",
                  policyId: "rpp_8340",
                  accountId: "acc_7910",
                  name,
                  createdAt: "2026-10-28T00:00:00Z",
                },
              })
            ).state,
          }),
        }),
      );
      const client = createPricingApiClient({
        baseUrl: "https://synthetic.test",
        fetch: async (input, init) => app.request(String(input), init),
      });
      const api = {
        ...apiFixture(),
        startRepricingDryRun: client.startRepricingDryRun,
        getRepricingDryRun: client.getRepricingDryRun,
      };
      let saved: RepricingPolicyState | null = null;
      const first = render(
        <PolicyEditorDrawer
          api={api}
          initialBody={authored}
          onClose={vi.fn()}
          onSave={async ({ body: next, dryRunId }) => {
            const receipt = await client.createRepricingPolicy({ name: next.name, dryRunId: dryRunId! });
            if (receipt.status !== "applied") throw new Error("Expected installed activation.");
            saved = receipt.state;
          }}
        />,
      );
      await screen.findByLabelText("Policy name");
      expect(screen.queryByText("Advanced rules", { exact: true })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
      await waitFor(() =>
        expect((screen.getByRole("button", { name: "Activate policy" }) as HTMLButtonElement).disabled).toBe(false),
      );
      fireEvent.click(screen.getByRole("button", { name: "Activate policy" }));
      await waitFor(() => expect(saved).not.toBeNull());
      first.unmount();
      const reopened = await client.getRepricingPolicy("rpp_8340");
      expect(reopened.rules).toEqual(authored.rules);
      const second = render(
        <PolicyEditorDrawer
          api={api}
          policyId="rpp_8340"
          initialTier="advanced"
          initialBody={{
            ...reopened,
            name: reopened.name!,
            scope: reopened.scope!,
            maxChangesPerDay: reopened.maxChangesPerDay!,
          }}
          onClose={vi.fn()}
          onSave={async ({ body: next }) => {
            const receipt = await client.reviseRepricingPolicy("rpp_8340", next);
            if (receipt.status !== "applied") throw new Error("Expected installed revision.");
            saved = receipt.state;
          }}
        />,
      );
      await screen.findByLabelText("Policy name");
      expect(screen.queryByLabelText("Adjustment (%)")).toBeNull();
      expect((screen.getByLabelText("Minimum price", { exact: true }) as HTMLInputElement).value).toBe("4.00");
      expect(screen.getByRole("combobox", { name: "Listings this policy prices" })).toBeTruthy();
      expect((screen.getByRole("button", { name: "Preview policy" }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole("button", { name: "Save policy" }) as HTMLButtonElement).disabled).toBe(false);
      if (kind !== "goal") {
        expect(screen.getByRole("combobox", { name: "Strategy" }).textContent).toContain(
          kind === "slow-stock" ? "Move slow stock" : "Track the market",
        );
        expect(
          screen
            .getByRole("slider", { name: kind === "slow-stock" ? "Markdown (%)" : "Market adjustment (%)" })
            .getAttribute("aria-valuenow"),
        ).toBe("12");
      }
      fill("Policy name", "Renamed simple");
      fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
      await waitFor(() => expect(previewed).toHaveLength(2));
      expect(previewed[1]!.rules).toEqual(authored.rules);
      fireEvent.click(screen.getByRole("button", { name: "Save policy" }));
      await waitFor(() => expect(saved?.name).toBe("Renamed simple"));
      second.unmount();
      const revised = await client.getRepricingPolicy("rpp_8340");
      expect(revised.authoringIntent).toEqual(authored.authoringIntent);
      render(
        <PolicyEditorDrawer
          api={api}
          policyId="rpp_8340"
          initialBody={{
            ...revised,
            name: revised.name!,
            scope: revised.scope!,
            maxChangesPerDay: revised.maxChangesPerDay!,
          }}
          onClose={vi.fn()}
          onSave={vi.fn()}
        />,
      );
      await screen.findByLabelText("Policy name");
      expect(screen.queryByText("This is a custom policy. Your advanced changes are kept.")).toBeNull();
      expect(screen.queryByLabelText("Adjustment (%)")).toBeNull();
    },
  );

  it("an advanced trailing-default edit removes the simple toggle and survives save and reload", async () => {
    const authored = compilePresetBody({
      preset: "slow-stock",
      name: "Slow stock",
      currencyCode: "USD",
      floor: { mode: "absolute", amount: "4.00" },
      knob: 12,
      scope: { kind: "all-listings" },
    });
    const save = vi.fn();
    const view = render(
      <PolicyEditorDrawer
        api={apiFixture()}
        initialBody={authored}
        policyId="rpp_8340"
        onClose={vi.fn()}
        onSave={save}
      />,
    );
    await screen.findByLabelText("Policy name");
    fireEvent.click(screen.getByRole("button", { name: "Change the details" }));
    expect(screen.getByRole("button", { name: "Back to simple settings" })).toBeTruthy();
    fireEvent.change(screen.getAllByLabelText("Adjustment (%)")[1]!, { target: { value: "-7" } });
    expect(screen.queryByRole("button", { name: "Back to simple settings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save policy" }));
    const next = save.mock.calls[0]![0].body;
    expect(next.rules[1].directive.offset.percent).toBe(-7);
    view.unmount();
    render(
      <PolicyEditorDrawer
        api={apiFixture()}
        initialBody={JSON.parse(JSON.stringify(next))}
        policyId="rpp_8340"
        onClose={vi.fn()}
        onSave={vi.fn()}
      />,
    );
    await screen.findByLabelText("Policy name");
    expect(screen.queryByRole("button", { name: "Back to simple settings" })).toBeNull();
    expect((screen.getAllByLabelText("Adjustment (%)")[1] as HTMLInputElement).value).toBe("-7");
  });

  it("explains unsupported goal versions without a preview or live write", async () => {
    const initialBody = {
      ...body,
      rules: [
        {
          ...body.rules[0]!,
          directive: {
            ...body.rules[0]!.directive,
            anchorChain: [
              {
                source: "curve-objective" as const,
                goalId: "fixed-percentile",
                goalVersion: 999,
                parameters: { percentile: 65 },
              },
            ],
          },
        },
      ],
    };
    const api = apiFixture();
    const onSave = vi.fn();
    const stale = bindAuthoringIntent(initialBody, {
      kind: "goal",
      goalId: "fixed-percentile",
      goalVersion: 999,
      parameters: { percentile: 65 },
    });
    render(<PolicyEditorDrawer api={api} initialBody={stale} policyId="rpp_8340" onClose={vi.fn()} onSave={onSave} />);
    expect(await screen.findByText(/This pricing goal can't be chosen any more/)).toBeTruthy();
    expect(api.startRepricingDryRun).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Back to simple settings" })).toBeNull();
  });
  it("opens an explicitly advanced conditional policy intact", async () => {
    const api = apiFixture();
    const conditional = {
      ...body,
      rules: [{ ...body.rules[0]!, conditions: [{ type: "quantity-at-least" as const, quantity: 2 }] }],
    };
    render(
      <PolicyEditorDrawer
        api={api}
        initialBody={conditional}
        initialTier="advanced"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await screen.findByLabelText("Policy name");
    expect(screen.getByText("Advanced rules", { exact: true })).toBeTruthy();
    expect((screen.getByLabelText("Policy name") as HTMLInputElement).value).toBe(conditional.name);
    expect(api.startRepricingDryRun).not.toHaveBeenCalled();
  });
  it("summary callers preserve Pricing message-only alerts without automatic focus", async () => {
    const api = apiFixture();
    vi.mocked(api.startRepricingDryRun).mockRejectedValue(
      new PricingApiError(400, {
        error: { code: "validation_failed", details: [{ field: "name", message: "Use a unique policy name." }] },
      }),
    );
    render(<PolicyEditorDrawer api={api} initialBody={body} onSave={vi.fn()} onClose={vi.fn()} />);
    const name = await screen.findByLabelText("Policy name");
    expect(screen.queryByRole("alert")).toBeNull();
    name.focus();
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await screen.findByText("Use a unique policy name.");
    const summary = screen.getByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(summary.getAttribute("aria-live")).toBe("assertive");
    expect(summary.getAttribute("tabindex")).toBe("-1");
    expect(within(summary).queryByRole("link")).toBeNull();
    expect(document.activeElement).toBe(name);
  });
  it.each([[], ["CAD"], ["CAD", "USD"]].map((listingCurrencyCodes) => ({ listingCurrencyCodes })))(
    "authoring prerequisites never invent currency or amounts: $listingCurrencyCodes",
    async ({ listingCurrencyCodes }) => {
      const api = apiFixture();
      vi.mocked(api.getRepricingAuthoringPrerequisites).mockResolvedValue({
        listingCurrencyCodes,
        hasCostBasis: false,
        goalAdoption: [],
        presets: repricingPresetControls(),
        editorDefaults: repricingEditorDefaults({ listingCurrencyCodes, hasCostBasis: false }),
      });
      render(<PolicyEditorDrawer api={api} onSave={vi.fn()} onClose={vi.fn()} />);
      expect(screen.getByText("Loading your currencies and costs")).toBeTruthy();
      const minimum = await screen.findByLabelText("Minimum price", { exact: true });
      expect((minimum as HTMLInputElement).value).toBe("");
      expect((screen.getByRole("button", { name: "Activate policy" }) as HTMLButtonElement).disabled).toBe(true);
      fill("Minimum price", "4.00");
      const preview = screen.getByRole("button", { name: "Preview policy" }) as HTMLButtonElement;
      expect(preview.disabled).toBe(listingCurrencyCodes.length !== 1);
      if (!listingCurrencyCodes.length) fill("Listing currency", "EUR");
      else if (listingCurrencyCodes.length > 1) await choose("Listing currency", "USD");
      fireEvent.click(preview);
      await waitFor(() => expect(api.startRepricingDryRun).toHaveBeenCalled());
      expect(vi.mocked(api.startRepricingDryRun).mock.calls[0]![0].rules[0]!.directive).toMatchObject({
        currencyCode: listingCurrencyCodes.length === 1 ? "CAD" : listingCurrencyCodes.length ? "USD" : "EUR",
        floor: { mode: "absolute", amount: "4.00" },
      });
    },
  );
  it("defaults cost-present accounts to cost plus 10% but requires the fallback; opens a two-rule preset without dropping younger stock", async () => {
    const api = apiFixture();
    vi.mocked(api.getRepricingAuthoringPrerequisites).mockResolvedValue({
      listingCurrencyCodes: ["CAD"],
      hasCostBasis: true,
      goalAdoption: [],
      presets: repricingPresetControls(),
      editorDefaults: repricingEditorDefaults({ listingCurrencyCodes: ["CAD"], hasCostBasis: true }),
    });
    render(<PolicyEditorDrawer api={api} onSave={vi.fn()} onClose={vi.fn()} />);
    await screen.findByLabelText("Margin above cost (%)");
    expect((screen.getByLabelText("Margin above cost (%)") as HTMLInputElement).value).toBe("10");
    expect((screen.getByLabelText("Minimum price when we don't know your cost") as HTMLInputElement).value).toBe("");
    fill("Minimum price when we don't know your cost", "4.00");
    await choose("Strategy", "Move slow stock");
    fireEvent.click(screen.getByRole("button", { name: "Change the details" }));
    expect(screen.getByText("Advanced rules", { exact: true })).toBeTruthy();
    expect(screen.getByText("Default rule (always last)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await waitFor(() => expect(api.startRepricingDryRun).toHaveBeenCalled());
    const rules = vi.mocked(api.startRepricingDryRun).mock.calls[0]![0].rules;
    expect(rules).toHaveLength(2);
    expect(rules[1]!.directive.offset).toEqual({ mode: "percent", percent: 0 });
    expect(
      rules.every(
        (rule) =>
          rule.directive.floor.mode === "cost-basis-plus-margin" &&
          rule.directive.floor.absoluteFallbackAmount === "4.00",
      ),
    ).toBe(true);
  });
  it("keeps unavailable facts distinct from empty success and preserves the existing body after retry", async () => {
    const api = apiFixture();
    vi.mocked(api.getRepricingAuthoringPrerequisites).mockRejectedValueOnce(
      new PricingApiError(404, { error: { code: "not_found" } }),
    );
    render(
      <PolicyEditorDrawer api={api} initialBody={body} policyId="rpp_synthetic" onSave={vi.fn()} onClose={vi.fn()} />,
    );
    await screen.findByText(/We couldn't load your currencies and costs/);
    expect(screen.queryByLabelText("Policy name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByLabelText("Policy name");
    expect((screen.getByLabelText("Policy name") as HTMLInputElement).value).toBe(body.name);
    expect((screen.getByLabelText("Listing currency") as HTMLInputElement).value).toBe("USD");
    fill("Policy name", "Unsaved edit");
    fireEvent.click(screen.getByRole("button", { name: "Open advanced rules" }));
    expect((screen.getByLabelText("Policy name") as HTMLInputElement).value).toBe("Unsaved edit");
    expect(api.getRepricingAuthoringPrerequisites).toHaveBeenCalledTimes(2);
  });
  it("requires a completed current-body run, invalidates it on edit and ignores a late response", async () => {
    const api = apiFixture();
    const onSave = vi.fn();
    render(<PolicyEditorDrawer api={api} initialBody={body} onSave={onSave} onClose={vi.fn()} />);
    await screen.findByLabelText("Policy name");
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Activate policy" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Activate policy" }));
    expect(onSave).toHaveBeenCalledWith({
      body,
      dryRunId: "synthetic-run",
      requestKey: expect.stringMatching(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i),
    });
    const firstSubmission = onSave.mock.calls[0]![0];
    fireEvent.click(screen.getByRole("button", { name: "Activate policy" }));
    expect(onSave).toHaveBeenNthCalledWith(2, firstSubmission);
    fill("Policy name", "Changed");
    expect((screen.getByRole("button", { name: "Activate policy" }) as HTMLButtonElement).disabled).toBe(true);
    let resolve!: (run: RepricingDryRun) => void;
    vi.mocked(api.startRepricingDryRun).mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    fill("Policy name", "Edited while preview starts");
    resolve(completed);
    await waitFor(() => expect(screen.getByRole("button", { name: "Preview policy" })).toBeTruthy());
    expect((screen.getByRole("button", { name: "Activate policy" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("refreshes completion through SSE and never gates revision on a preview", async () => {
    const api = apiFixture();
    const queued = { ...completed, status: "queued" as const, summary: null };
    vi.mocked(api.startRepricingDryRun).mockResolvedValue(queued);
    vi.mocked(api.getRepricingDryRun).mockResolvedValue(queued);
    render(
      <PolicyEditorDrawer api={api} initialBody={body} policyId="rpp_synthetic" onSave={vi.fn()} onClose={vi.fn()} />,
    );
    await screen.findByLabelText("Policy name");
    expect((screen.getByRole("button", { name: "Save policy" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await waitFor(() => expect(subscribeDurableJobStatus).toHaveBeenCalled());
    vi.mocked(api.getRepricingDryRun).mockResolvedValue(completed);
    vi.mocked(subscribeDurableJobStatus).mock.calls.at(-1)![0].onStatus({ status: "completed" });
    await screen.findByText(/Previewed .* over 1 listings/);
  });
  it("any-mode is advanced-only and requires an explicitly entered band", async () => {
    const api = apiFixture();
    const initialBody = {
      ...body,
      rules: [
        {
          ...body.rules[0]!,
          directive: { ...body.rules[0]!.directive, anchorChain: [{ source: "lowest-competing-ask" as const }] },
        },
      ],
    };
    render(<PolicyEditorDrawer api={api} initialBody={initialBody} onSave={vi.fn()} onClose={vi.fn()} />);
    await screen.findByLabelText("Policy name");
    expect(screen.queryByRole("combobox", { name: "Listings to compare with" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open advanced rules" }));
    await choose("Listings to compare with", "All listings");
    expect(screen.getByText("Set a limit when comparing with all listings")).toBeTruthy();
    const band = screen.getByLabelText("Lowest allowed (% of market estimate)") as HTMLInputElement;
    expect(band.value).toBe("");
    fill("Lowest allowed (% of market estimate)", "80");
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await waitFor(() => expect(api.startRepricingDryRun).toHaveBeenCalled());
    expect(vi.mocked(api.startRepricingDryRun).mock.calls[0]![0].rules[0]!.directive.anchorChain).toEqual([
      { source: "lowest-competing-ask", strata: "any", band: { ground: "market-estimate", minPercentOfGround: 80 } },
    ]);
  });
  it.each(["empty-rules", "invalid-floor"])(
    "domain validation details reach ValidationSummary unchanged through the real dry-run route/client: %s",
    async (kind) => {
      const api = apiFixture();
      const app = new Hono<PricingApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_synthetic",
          tenantId: "tnt_identity",
          userId: "usr_synthetic",
          accountId: "acc_7910",
          membershipId: "mbr_synthetic",
          roleKey: "owner",
          permissions: ["pricing.manage"],
        });
        c.set("context", dryRunContext);
        return next();
      });
      app.route(
        "/account/repricing-policies/dry-runs",
        createRepricingDryRunRoutes({
          enqueueDryRun: async (input) => ({
            ...completed,
            body: validateRepricingDryRunBody(input.body, input.sellerAccountId),
          }),
          getDryRun: async () => null,
          listDryRuns: async () => [],
          listDryRunTraces: async () => [],
          listDryRunEvents: async () => [],
          waitForDryRunEvents: async () => undefined,
        }),
      );
      api.startRepricingDryRun = createPricingApiClient({
        baseUrl: "https://synthetic.test",
        fetch: async (input, init) => app.request(String(input), init),
      }).startRepricingDryRun;
      const invalid =
        kind === "empty-rules"
          ? { ...body, rules: [] }
          : {
              ...body,
              rules: body.rules.map((rule) => ({
                ...rule,
                directive: { ...rule.directive, floor: { mode: "absolute" as const, amount: "0" } },
              })),
            };
      render(<PolicyEditorDrawer api={api} initialBody={invalid} onSave={vi.fn()} onClose={vi.fn()} />);
      await screen.findByLabelText("Policy name");
      fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
      const message =
        kind === "empty-rules"
          ? "A repricing policy must define at least one rule."
          : "Floor amount must be greater than zero.";
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toContain(message);
    },
  );
  it("domain validation details use safe fallback for code-only and internal failures", async () => {
    const api = apiFixture();
    vi.mocked(api.startRepricingDryRun).mockRejectedValue(
      new PricingApiError(400, { error: { code: "validation_failed", message: "internal-sentinel" } }),
    );
    render(<PolicyEditorDrawer api={api} initialBody={body} onSave={vi.fn()} onClose={vi.fn()} />);
    await screen.findByLabelText("Policy name");
    fireEvent.click(screen.getByRole("button", { name: "Preview policy" }));
    await screen.findByText("We couldn't save this policy. Check what you entered and try again.");
    expect(document.body.textContent).not.toContain("internal-sentinel");
  });
});
