import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertRepresentativeProductContentsReconciled,
  assertRepresentativeCanaryBuyerVisible,
  assertRepresentativeCommerceStateRunAllowed,
  assertRepresentativeCommerceStateEvidenceIsSupportSafe,
  awaitNativeHostProjection,
  buildRepresentativeCatalogReplayBinding,
  buildRepresentativeCommerceCatalogSelection,
  selectChromeUatRepresentativePersona,
  selectPendingPaymentSaleRepresentativePersona,
  representativeProductContentsProjectionPlan,
  writeRepresentativeCommerceStateEvidence,
  type RepresentativeCommerceStateEvidence,
} from "../src/representative-commerce-state";

describe("representative commerce state refresh guardrails", () => {
  it("fails rather than reporting a green refresh when Product Contents fixture items are not projected", () => {
    expect(() => assertRepresentativeProductContentsReconciled(false)).toThrow(
      "Representative Product Contents reconciliation requires both fixture Catalog Items to be projected.",
    );
    expect(() => assertRepresentativeProductContentsReconciled(true)).not.toThrow();
  });

  it("projects the representative Product Contents scenario into Catalog detail and Discovery search surfaces", () => {
    expect(representativeProductContentsProjectionPlan).toEqual({
      beforeContents: { contextName: "catalog", projectionName: "catalog-item-projection" },
      afterContents: [
        { contextName: "catalog", projectionName: "catalog-product-contents-projection" },
        { contextName: "discovery", projectionName: "discovery-item-detail-projection" },
        { contextName: "discovery", projectionName: "discovery-search-item-projection" },
      ],
    });
  });

  // As a resolved sourced group does, the group's own refresh never reports it caught up; only its
  // status after the runners' checkpoints are refreshed against their source heads does.
  function nativeHostGroup(
    projectionName: string,
    caughtUpAfterRunnerRefreshes: number,
    later: Readonly<{
      appendedPerRefresh?: number;
      blockedStreamCount?: number;
      revisionStale?: boolean;
      recoveryRequired?: boolean;
    }> = {},
  ) {
    let runnerRefreshes = 0;
    const runner = {
      order: 1,
      sourceContextName: "catalog",
      refreshStatus: vi.fn(async () => {
        runnerRefreshes += 1;
      }),
    };
    const group = {
      targetContextName: "discovery",
      projectionName,
      subscriptionRunners: [runner],
      refreshStatus: vi.fn(async () => ({ caughtUp: false })),
      getStatus: vi.fn(() => ({
        blockedStreamCount: later.blockedStreamCount ?? 0,
        revisionStale: later.revisionStale ?? false,
        recoveryRequired: later.recoveryRequired ?? false,
        subscriptions: [
          {
            checkpointKey: "synthetic-checkpoint",
            // The wait began at head 100.
            lastGlobalPosition: runnerRefreshes >= caughtUpAfterRunnerRefreshes ? "100" : "99",
            sourceHeadGlobalPosition: String(100 + (later.appendedPerRefresh ?? 0) * (runnerRefreshes - 1)),
          },
        ],
      })),
      apply: vi.fn(),
    };
    return { group, runner };
  }

  it("waits for the native Discovery host to catch a group up without applying it", async () => {
    const { group, runner } = nativeHostGroup("discovery-search-item-projection", 3);
    const runtime = { projectionGroups: [group] } as never;
    const steps: string[] = [];
    const runStep = (async (name: string, run: (signal: AbortSignal) => Promise<unknown>) => {
      steps.push(name);
      return run(new AbortController().signal);
    }) as never;

    await awaitNativeHostProjection(
      runtime,
      "discovery",
      "discovery-search-item-projection",
      { pollIntervalMs: 0 },
      runStep,
    );

    expect(runner.refreshStatus).toHaveBeenCalledTimes(3);
    expect(group.getStatus).toHaveBeenCalledTimes(3);
    expect(group.apply).not.toHaveBeenCalled();
    expect(steps).toEqual(["await native host discovery.discovery-search-item-projection"]);
  });

  it("removes each poll's abort listener so a long wait does not accumulate them", async () => {
    const { group } = nativeHostGroup("discovery-search-item-projection", 5);
    const signal = new AbortController().signal;
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    const runStep = (async (_name: string, run: (signal: AbortSignal) => Promise<unknown>) => run(signal)) as never;

    await awaitNativeHostProjection(
      { projectionGroups: [group] } as never,
      "discovery",
      "discovery-search-item-projection",
      { pollIntervalMs: 0 },
      runStep,
    );

    expect(added).toHaveBeenCalledTimes(4);
    expect(removed).toHaveBeenCalledTimes(4);
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(
      added.mock.calls.map(([, listener]) => listener),
    );
  });

  it("waits only for what the sources held at the start while an import keeps appending", async () => {
    const { group, runner } = nativeHostGroup("discovery-search-item-projection", 3, { appendedPerRefresh: 7 });
    const controller = new AbortController();
    // Without a fixed target the wait never ends, so end it as the step timeout would.
    const timer = setTimeout(() => controller.abort(new Error("step timed out")), 1_000);
    const runStep = (async (_name: string, run: (signal: AbortSignal) => Promise<unknown>) =>
      run(controller.signal)) as never;

    await awaitNativeHostProjection(
      { projectionGroups: [group] } as never,
      "discovery",
      "discovery-search-item-projection",
      { pollIntervalMs: 0 },
      runStep,
    ).finally(() => clearTimeout(timer));

    expect(runner.refreshStatus).toHaveBeenCalledTimes(3);
  });

  // Waits on a group that is caught up but for its blocked streams, and gives up as the step timeout would.
  async function awaitBlockedGroup(
    streams: readonly Readonly<{ streamId: string; state: string; position: string }>[],
    later: Readonly<{ revisionStale?: boolean; recoveryRequired?: boolean }> = {},
  ) {
    const { group } = nativeHostGroup("discovery-search-item-projection", 1, {
      blockedStreamCount: streams.length,
      ...later,
    });
    const projection_key = "discovery-search-item-projection:catalog:v1";
    const query = vi.fn(async (sql: string) => ({
      rows: streams.map(({ streamId, state, position }) =>
        sql.includes("event_projection_blocked_streams")
          ? {
              projection_key,
              stream_id: streamId,
              first_blocked_global_position: position,
              first_blocked_stream_version: 1,
              last_seen_global_position: position,
              deferred_event_count: 0,
              state,
            }
          : {
              projection_key,
              event_id: `evt_${position}`,
              stream_id: streamId,
              stream_version: 1,
              event_type: "catalog.reference-record.created",
              projection_kind: "subscription",
              failure_kind: "poison",
              global_position: position,
              error_message: "duplicate key value: secret detail",
              retry_count: 0,
              first_seen_at: "2026-01-01T00:00:00Z",
              last_seen_at: "2026-01-01T00:00:00Z",
              state,
            },
      ),
    }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("step timed out")), 20);
    const runStep = (async (_name: string, run: (signal: AbortSignal) => Promise<unknown>) =>
      run(controller.signal)) as never;
    const failure = await awaitNativeHostProjection(
      {
        projectionGroups: [group],
        mountedContexts: [{ contextName: "discovery", pool: { query } }],
        subscriptionRunners: [
          {
            checkpointKey: projection_key,
            targetContextName: "discovery",
            projectionName: "discovery-search-item-projection",
          },
        ],
      } as never,
      "discovery",
      "discovery-search-item-projection",
      { pollIntervalMs: 0 },
      runStep,
    ).then(
      () => "accepted",
      (error: Error) => error.message,
    );
    clearTimeout(timer);
    return failure;
  }

  it("refuses a group with a blocked stream at once, naming the stream without its stored error", async () => {
    const failure = await awaitBlockedGroup([
      { streamId: "catalog.reference-record-ref_1", state: "blocked", position: "41" },
      { streamId: "identity.account-acc_private", state: "blocked", position: "42" },
    ]);

    expect(failure).toBe(
      "Projection 'discovery.discovery-search-item-projection' cannot catch up: 2 blocked stream(s) need repair: " +
        "catalog.reference-record-ref_1 at catalog.reference-record.created 41; " +
        "identity.account-[account] at catalog.reference-record.created 42. " +
        "Read the error in Projection Operations, fix its cause and retry the stream.",
    );
  });

  it("names only the first blocked streams", async () => {
    const failure = await awaitBlockedGroup(
      Array.from({ length: 7 }, (_, index) => ({ streamId: `s-${index}`, state: "blocked", position: `${index}` })),
    );

    expect(failure).toContain("7 blocked stream(s)");
    expect(failure).toContain("s-4 at catalog.reference-record.created 4; and 2 more.");
    expect(failure).not.toContain("s-5");
  });

  it.each([
    ["an operator is retrying the stream", "retrying", {}],
    ["a new revision still has to rebuild the group", "blocked", { revisionStale: true }],
    ["the group is recovering", "blocked", { recoveryRequired: true }],
  ])("keeps waiting, and never accepts the group, while %s", async (_name, state, later) => {
    await expect(awaitBlockedGroup([{ streamId: "s-1", state, position: "1" }], later)).resolves.toBe("step timed out");
  });

  it("stops waiting for the native Discovery host when the step is aborted", async () => {
    const { group } = nativeHostGroup("discovery-category-projection", Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    controller.abort(new Error("step timed out"));
    const runStep = (async (_name: string, run: (signal: AbortSignal) => Promise<unknown>) =>
      run(controller.signal)) as never;

    await expect(
      awaitNativeHostProjection(
        { projectionGroups: [group] } as never,
        "discovery",
        "discovery-category-projection",
        { pollIntervalMs: 0 },
        runStep,
      ),
    ).rejects.toThrow("step timed out");
  });

  it("accepts only a currency-complete positive-quantity canary visible in Marketplace and Discovery", async () => {
    const services = representativeCanaryReadServices();

    await expect(
      assertRepresentativeCanaryBuyerVisible(services, representativeCanaryListing()),
    ).resolves.toBeUndefined();
    expect(services.marketplace.getSellerListing).toHaveBeenCalledWith(
      "lst_repr_canary",
      "acc_repr_card_vault_account",
    );
    expect(services.marketplace.getMarketSummaryForItem).toHaveBeenCalledWith("cat_pokemon::");
    expect(services.discovery.getItemDetail).toHaveBeenCalledWith("cat_pokemon");
  });

  it("fails closed when either buyer-visible read model is incomplete", async () => {
    const marketplaceMissing = representativeCanaryReadServices({ marketplaceVisibleQuantity: 0 });
    const discoveryMissing = representativeCanaryReadServices({ discoveryCurrencyCode: null });

    await expect(
      assertRepresentativeCanaryBuyerVisible(marketplaceMissing, representativeCanaryListing()),
    ).rejects.toThrow("must be buyer-visible in Marketplace and Discovery");
    await expect(
      assertRepresentativeCanaryBuyerVisible(discoveryMissing, representativeCanaryListing()),
    ).rejects.toThrow("must be buyer-visible in Marketplace and Discovery");
  });

  it("allows confirmed staging runs", () => {
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "staging",
        confirmation: "seed staging commerce",
      }),
    ).not.toThrow();
  });

  it("rejects production runs even when confirmed", () => {
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "production",
        confirmation: "seed staging commerce",
      }),
    ).toThrow("representative-commerce-state cannot run when DEPLOYMENT_ENVIRONMENT=production.");
  });

  it("requires an explicit confirmation phrase", () => {
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "staging",
        confirmation: "yes",
      }),
    ).toThrow("REPRESENTATIVE_COMMERCE_STATE_CONFIRM must exactly equal 'seed staging commerce'");
  });

  it("requires a local override outside dev, test, or staging", () => {
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "remote-dev",
        confirmation: "seed staging commerce",
      }),
    ).toThrow(
      "representative-commerce-state requires staging, test/dev, an identified ephemeral verification namespace",
    );

    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "remote-dev",
        confirmation: "seed staging commerce",
        localOverride: "true",
      }),
    ).not.toThrow();
  });

  it("allows only strictly identified ephemeral verification previews", () => {
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "preview",
        confirmation: "seed staging commerce",
        ephemeralVerificationNamespace: "chase-sets-verify-12345-1",
      }),
    ).not.toThrow();
    // Merge-gate verification namespaces (#5838) share the disposable
    // in-cluster contract and are equally allowed.
    expect(() =>
      assertRepresentativeCommerceStateRunAllowed({
        deploymentEnvironment: "preview",
        confirmation: "seed staging commerce",
        ephemeralVerificationNamespace: "chase-sets-gate-12345-1",
      }),
    ).not.toThrow();
    for (const namespace of ["chase-sets-pr-4056", "chase-sets-gate-abc-1", "chase-sets-gate-1-1-fixture"]) {
      expect(() =>
        assertRepresentativeCommerceStateRunAllowed({
          deploymentEnvironment: "preview",
          confirmation: "seed staging commerce",
          ephemeralVerificationNamespace: namespace,
        }),
      ).toThrow("identified ephemeral verification namespace");
    }
  });
});

describe("representative commerce state evidence artifact", () => {
  it("closes the selected Catalog Item set over a sorted exact digest and count", () => {
    expect(buildRepresentativeCommerceCatalogSelection(["cat_b", "cat_a", "cat_b"])).toEqual({
      selectedCatalogItemIds: ["cat_a", "cat_b"],
      selectedCatalogItemCount: 2,
      selectedCatalogItemDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
  });

  it("carries only immutable support-safe replay identities into commerce completion", () => {
    expect(
      buildRepresentativeCatalogReplayBinding({
        schemaVersion: "representative-catalog-replay.receipt/v1",
        type: "representative-catalog-replay.complete",
        checkedAt: "2026-07-23T12:00:00.000Z",
        replayRunIdentity: `sha256:${"a".repeat(64)}`,
        packSetIdentity: `sha256:${"b".repeat(64)}`,
        replayStateIdentity: `sha256:${"c".repeat(64)}`,
        packs: [{ mutableProviderPayload: "not-forwarded" }],
      }),
    ).toEqual({
      replayRunIdentity: `sha256:${"a".repeat(64)}`,
      packSetIdentity: `sha256:${"b".repeat(64)}`,
      replayStateIdentity: `sha256:${"c".repeat(64)}`,
    });
  });

  it("writes the support-safe selector evidence payload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "representative-commerce-state-"));
    const outPath = join(dir, "representative-commerce-state-evidence.json");
    try {
      await writeRepresentativeCommerceStateEvidence(outPath, {
        ...supportSafeRepresentativeEvidence(),
        representativeOfferCount: 2,
        representativeOfferBuyerAccountCount: 1,
        representativeOfferSkippedCount: 3,
      });

      const evidence = JSON.parse(await readFile(outPath, "utf8"));
      expect(evidence).toMatchObject({
        schemaVersion: "representative-commerce-state.evidence/v2",
        type: "representative-commerce-state.complete",
        representativeOfferCount: 2,
        representativeOfferBuyerAccountCount: 1,
        representativeOfferSkippedCount: 3,
        chromeUatSelector: {
          schemaVersion: "representative-commerce-state.chrome-uat-selector/v1",
          status: "operator-action-required",
          recommendedOperatorActionPersonaAlias: "card-vault",
        },
        pendingPaymentSaleSelector: {
          schemaVersion: "representative-commerce-state.pending-payment-sale-selector/v1",
          status: "ready",
          selectedPersonaAlias: "sealed-stockroom",
        },
      });
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("rejects private identifiers before writing selector evidence", () => {
    expect(() =>
      assertRepresentativeCommerceStateEvidenceIsSupportSafe({
        ...supportSafeRepresentativeEvidence(),
        representativeOrderingSupplyState: { latestOrderId: "ord_private" },
      }),
    ).toThrow("Representative commerce state evidence leaked private values: order-id");
  });
});

describe("representative pending-payment sale selector", () => {
  it("selects a magic-link-ready seller with pending-payment sales without requiring payout readiness", async () => {
    const selection = await selectPendingPaymentSaleRepresentativePersona(
      pendingPaymentSaleSelectorServices({
        aliasesWithPendingPaymentSales: new Map([
          [
            "card-vault",
            {
              pendingPaymentSaleCount: 2,
              pendingPaymentOfferAcceptanceSaleCount: 1,
            },
          ],
        ]),
      }),
    );

    expect(selection).toEqual({
      schemaVersion: "representative-commerce-state.pending-payment-sale-selector/v1",
      status: "ready",
      selectedPersonaAlias: "card-vault",
      checkedPersonaCount: 2,
      evidencePolicy: "support-safe",
      sellerSalesPath: "/account/sales",
      selectedSaleRouteTemplate: "/account/sales/:orderId",
      nextOperatorAction: "use-selected-private-login-open-sales-and-record-redacted-pending-payment-uat",
      personas: [
        {
          personaAlias: "card-vault",
          chromeLogin: "magic-link-ready",
          pendingPaymentSaleCount: 2,
          pendingPaymentOfferAcceptanceSaleCount: 1,
        },
        {
          personaAlias: "sealed-stockroom",
          chromeLogin: "magic-link-ready",
          pendingPaymentSaleCount: 0,
          pendingPaymentOfferAcceptanceSaleCount: 0,
        },
      ],
    });

    const serialized = JSON.stringify(selection);
    expect(serialized).not.toContain("acc_repr_");
    expect(serialized).not.toContain("usr_repr_");
    expect(serialized).not.toContain("ord_");
    expect(serialized).not.toContain("@");
  });

  it("keeps the pending-payment selector unavailable when login or sale state is missing", async () => {
    const selection = await selectPendingPaymentSaleRepresentativePersona(
      pendingPaymentSaleSelectorServices({
        aliasesWithPendingPaymentSales: new Map([
          [
            "card-vault",
            {
              pendingPaymentSaleCount: 1,
              pendingPaymentOfferAcceptanceSaleCount: 1,
            },
          ],
        ]),
        loginReadyAliases: new Set(["sealed-stockroom"]),
      }),
    );

    expect(selection).toMatchObject({
      status: "not-available",
      selectedPersonaAlias: null,
      selectedSaleRouteTemplate: null,
      nextOperatorAction: "refresh-representative-state-and-rerun-selector",
    });
    expect(selection.personas).toEqual([
      {
        personaAlias: "card-vault",
        chromeLogin: "not-ready",
        pendingPaymentSaleCount: 1,
        pendingPaymentOfferAcceptanceSaleCount: 1,
      },
      {
        personaAlias: "sealed-stockroom",
        chromeLogin: "magic-link-ready",
        pendingPaymentSaleCount: 0,
        pendingPaymentOfferAcceptanceSaleCount: 0,
      },
    ]);
  });
});

describe("representative Chrome UAT persona selector", () => {
  it("selects the first support-safe persona with Chrome login, payout readiness, inventory, and listings", async () => {
    const selection = await selectChromeUatRepresentativePersona(
      selectorServices({
        readyAliases: new Set(["card-vault"]),
      }),
    );

    expect(selection).toEqual({
      schemaVersion: "representative-commerce-state.chrome-uat-selector/v1",
      status: "ready",
      selectedPersonaAlias: "card-vault",
      recommendedOperatorActionPersonaAlias: "card-vault",
      checkedPersonaCount: 2,
      evidencePolicy: "support-safe",
      nextOperatorAction: "use-selected-private-login-and-record-redacted-uat",
      personas: [
        {
          personaAlias: "card-vault",
          chromeLogin: "magic-link-ready",
          payoutReadiness: "ready",
          listingState: "owned-mutable",
          activeListingCount: 2,
          mutableListingCount: 3,
          inventoryItemCount: 4,
          blockerCategories: [],
        },
        expect.objectContaining({
          personaAlias: "sealed-stockroom",
          payoutReadiness: "not-ready",
          blockerCategories: ["payout-not-ready"],
        }),
      ],
    });

    const serialized = JSON.stringify(selection);
    expect(serialized).not.toContain("acc_repr_");
    expect(serialized).not.toContain("usr_repr_");
    expect(serialized).not.toContain("lst_repr_");
    expect(serialized).not.toContain("inv_repr_");
    expect(serialized).not.toContain("acct_");
    expect(serialized).not.toContain("@");
  });

  it("reports the private operator action when no persona is payout-ready", async () => {
    const selection = await selectChromeUatRepresentativePersona(
      selectorServices({
        readyAliases: new Set(),
      }),
    );

    expect(selection.status).toBe("operator-action-required");
    expect(selection.selectedPersonaAlias).toBeNull();
    expect(selection.recommendedOperatorActionPersonaAlias).toBe("card-vault");
    expect(selection.nextOperatorAction).toBe("complete-private-payout-setup-for-recommended-persona");
    expect(selection.personas.map((persona) => persona.blockerCategories)).toEqual([
      ["payout-not-ready"],
      ["payout-not-ready"],
    ]);
  });

  it("identifies missing owned listing state without exposing the underlying ids", async () => {
    const selection = await selectChromeUatRepresentativePersona(
      selectorServices({
        readyAliases: new Set(["card-vault"]),
        aliasesWithListings: new Set(),
      }),
    );

    expect(selection.status).toBe("operator-action-required");
    expect(selection.personas[0]).toMatchObject({
      personaAlias: "card-vault",
      payoutReadiness: "ready",
      listingState: "missing",
      activeListingCount: 0,
      mutableListingCount: 0,
      blockerCategories: ["owned-active-listing-missing"],
    });
  });

  it("counts auto-managed Inventory stock referenced by representative listings", async () => {
    const inventoryQueries: [string, readonly unknown[] | undefined][] = [];
    const selection = await selectChromeUatRepresentativePersona({
      identityDb: {
        query: async <Row>() => ({
          rows: [{ account_ready: true, membership_ready: true, magic_link_ready: true }] as Row[],
        }),
      },
      settlementDb: {
        query: async <Row>() => ({
          rows: [
            {
              status: "ready",
              has_provider_reference: true,
              onboarding_status: "complete",
              payout_capability_status: "active",
              payout_destination_status: "ready",
            },
          ] as Row[],
        }),
      },
      marketplaceDb: {
        query: async <Row>() => ({
          rows: [
            {
              active_listing_count: "1",
              mutable_listing_count: "1",
              representative_inventory_item_ids: ["inv_listing_stock_representative"],
            },
          ] as Row[],
        }),
      },
      inventoryDb: {
        query: async <Row>(sql: string, params?: readonly unknown[]) => {
          inventoryQueries.push([sql, params]);

          return {
            rows: [
              {
                inventory_item_count:
                  Array.isArray(params?.[1]) && params[1].includes("inv_listing_stock_representative") ? "1" : "0",
              },
            ] as Row[],
          };
        },
      },
    });

    expect(selection.status).toBe("ready");
    expect(selection.personas[0]).toMatchObject({
      personaAlias: "card-vault",
      listingState: "owned-mutable",
      inventoryItemCount: 1,
      blockerCategories: [],
    });
    expect(String(inventoryQueries[0]?.[0])).toContain("item_id = ANY($2::text[])");
    expect(String(inventoryQueries[0]?.[0])).not.toContain("inv$_repr$_%");
  });
});

function selectorServices(
  options: Readonly<{
    readyAliases: ReadonlySet<string>;
    aliasesWithListings?: ReadonlySet<string>;
    aliasesWithInventory?: ReadonlySet<string>;
  }>,
): Parameters<typeof selectChromeUatRepresentativePersona>[0] {
  const aliasesWithListings = options.aliasesWithListings ?? new Set(["card-vault", "sealed-stockroom"]);
  const aliasesWithInventory = options.aliasesWithInventory ?? new Set(["card-vault", "sealed-stockroom"]);

  return {
    identityDb: {
      query: async <Row>() => ({
        rows: [{ account_ready: true, membership_ready: true, magic_link_ready: true }] as Row[],
      }),
    },
    settlementDb: {
      query: async <Row>(_sql: string, params?: readonly unknown[]) => {
        const alias = personaAliasForAccount(String(params?.[0] ?? ""));
        const ready = options.readyAliases.has(alias);

        return {
          rows: [
            {
              status: ready ? "ready" : "pending",
              has_provider_reference: ready,
              onboarding_status: ready ? "complete" : "pending",
              payout_capability_status: ready ? "active" : "pending",
              payout_destination_status: ready ? "ready" : "missing",
            },
          ] as Row[],
        };
      },
    },
    marketplaceDb: {
      query: async <Row>(_sql: string, params?: readonly unknown[]) => {
        const alias = personaAliasForAccount(String(params?.[0] ?? ""));
        const hasListings = aliasesWithListings.has(alias);

        return {
          rows: [
            {
              active_listing_count: hasListings ? "2" : "0",
              mutable_listing_count: hasListings ? "3" : "0",
              representative_inventory_item_ids: hasListings ? [`inv_listing_stock_${alias}`] : [],
            },
          ] as Row[],
        };
      },
    },
    inventoryDb: {
      query: async <Row>(_sql: string, params?: readonly unknown[]) => {
        const alias = personaAliasForAccount(String(params?.[0] ?? ""));

        return {
          rows: [{ inventory_item_count: aliasesWithInventory.has(alias) ? "4" : "0" }] as Row[],
        };
      },
    },
  };
}

function pendingPaymentSaleSelectorServices(
  options: Readonly<{
    aliasesWithPendingPaymentSales: ReadonlyMap<
      string,
      Readonly<{ pendingPaymentSaleCount: number; pendingPaymentOfferAcceptanceSaleCount: number }>
    >;
    loginReadyAliases?: ReadonlySet<string>;
  }>,
): Parameters<typeof selectPendingPaymentSaleRepresentativePersona>[0] {
  const loginReadyAliases = options.loginReadyAliases ?? new Set(["card-vault", "sealed-stockroom"]);

  return {
    identityDb: {
      query: async <Row>(_sql: string, params?: readonly unknown[]) => {
        const alias = personaAliasForUser(String(params?.[1] ?? ""));
        const ready = loginReadyAliases.has(alias);

        return {
          rows: [{ account_ready: ready, membership_ready: ready, magic_link_ready: ready }] as Row[],
        };
      },
    },
    orderingDb: {
      query: async <Row>(_sql: string, params?: readonly unknown[]) => {
        const alias = personaAliasForAccount(String(params?.[0] ?? ""));
        const sale = options.aliasesWithPendingPaymentSales.get(alias);

        return {
          rows: [
            {
              pending_payment_sale_count: sale?.pendingPaymentSaleCount ?? 0,
              pending_payment_offer_acceptance_sale_count: sale?.pendingPaymentOfferAcceptanceSaleCount ?? 0,
            },
          ] as Row[],
        };
      },
    },
  };
}

function personaAliasForAccount(accountId: string): string {
  if (accountId.includes("card_vault")) {
    return "card-vault";
  }
  if (accountId.includes("sealed_stockroom")) {
    return "sealed-stockroom";
  }

  return "unknown";
}

function personaAliasForUser(userId: string): string {
  if (userId.includes("card_vault")) {
    return "card-vault";
  }
  if (userId.includes("sealed_stockroom")) {
    return "sealed-stockroom";
  }

  return "unknown";
}

function supportSafeRepresentativeEvidence(): RepresentativeCommerceStateEvidence {
  return {
    schemaVersion: "representative-commerce-state.evidence/v2",
    type: "representative-commerce-state.complete",
    checkedAt: "2026-06-30T00:00:00.000Z",
    environmentName: "staging",
    dataProfiles: ["representative-commerce"],
    catalogItemLimit: 50,
    sourceCatalogCandidateCount: 50,
    plannedCatalogCandidateCount: 50,
    priorityCatalogCandidateCount: 0,
    selectedCatalogItemIds: ["cat_representative_1"],
    selectedCatalogItemCount: 1,
    selectedCatalogItemDigest: "sha256:1d94590101dbd8f091f46d7fe7434ee3bfb17c66f9e1ba875cf7964016124100",
    commerceStateIdentity: "sha256:283f91fee069685c645d62e4616f07098a40b6a5f9ef90ec9e2c2411aa767c46",
    commerceBindingIdentity: "sha256:529d150e58dce32f5274cf7e8ec666f1ce3f4aa3102087930d11c819b4e23909",
    representativeCatalogReplay: null,
    marketplaceReconciledCatalogItemCount: 0,
    inventoryReconciledCatalogItemCount: 0,
    representativeInventoryStockCount: 0,
    representativeInventoryStockAccountCount: 0,
    representativeListingCount: 0,
    representativeListingAccountCount: 0,
    representativeOfferCount: 0,
    representativeOfferBuyerAccountCount: 0,
    representativeOfferSkippedCount: 0,
    representativeAcceptedOfferCount: 0,
    representativeAcceptedOfferSkippedCount: 0,
    representativeOrderingSupplyState: { listingCount: 50, inventoryItemCount: 50 },
    representativeDiscoveryMarketState: { listingCount: 50, offerCount: 50 },
    chromeUatSelector: {
      schemaVersion: "representative-commerce-state.chrome-uat-selector/v1",
      status: "operator-action-required",
      selectedPersonaAlias: null,
      recommendedOperatorActionPersonaAlias: "card-vault",
      checkedPersonaCount: 2,
      evidencePolicy: "support-safe",
      nextOperatorAction: "complete-private-payout-setup-for-recommended-persona",
      personas: [
        {
          personaAlias: "card-vault",
          chromeLogin: "magic-link-ready",
          payoutReadiness: "not-ready",
          listingState: "owned-mutable",
          activeListingCount: 151,
          mutableListingCount: 154,
          inventoryItemCount: 154,
          blockerCategories: ["payout-not-ready"],
        },
      ],
    },
    pendingPaymentSaleSelector: {
      schemaVersion: "representative-commerce-state.pending-payment-sale-selector/v1",
      status: "ready",
      selectedPersonaAlias: "sealed-stockroom",
      checkedPersonaCount: 2,
      evidencePolicy: "support-safe",
      sellerSalesPath: "/account/sales",
      selectedSaleRouteTemplate: "/account/sales/:orderId",
      nextOperatorAction: "use-selected-private-login-open-sales-and-record-redacted-pending-payment-uat",
      personas: [
        {
          personaAlias: "sealed-stockroom",
          chromeLogin: "magic-link-ready",
          pendingPaymentSaleCount: 1,
          pendingPaymentOfferAcceptanceSaleCount: 1,
        },
      ],
    },
    contexts: ["identity", "settlement", "marketplace", "ordering"],
  };
}

function representativeCanaryListing() {
  return {
    catalogItemId: "cat_pokemon",
    accountId: "acc_repr_card_vault_account",
    inventoryItemId: "inv_repr_canary",
    listingId: "lst_repr_canary",
    status: "price-repaired" as const,
  };
}

function representativeCanaryReadServices(
  options: Readonly<{
    marketplaceVisibleQuantity?: number;
    discoveryCurrencyCode?: string | null;
  }> = {},
) {
  const marketplaceVisibleQuantity = options.marketplaceVisibleQuantity ?? 2;
  const discoveryCurrencyCode = options.discoveryCurrencyCode === undefined ? "USD" : options.discoveryCurrencyCode;
  const listing = {
    listing_id: "lst_repr_canary",
    price_amount: "9.99",
    price_currency_code: "USD",
    listing_stream_version: 3,
    visible_quantity: marketplaceVisibleQuantity,
  };

  return {
    marketplace: {
      getSellerListing: vi.fn(async () => ({ ...listing, product_id: "cat_pokemon::" })),
      getMarketSummaryForItem: vi.fn(async () => ({
        active_listing_count: marketplaceVisibleQuantity > 0 ? 1 : 0,
        total_visible_quantity: marketplaceVisibleQuantity,
      })),
      listItemListings: vi.fn(async () => (marketplaceVisibleQuantity > 0 ? [listing] : [])),
    },
    discovery: {
      getItemDetail: vi.fn(async () => ({
        market_summary: discoveryCurrencyCode === null ? null : { active_listing_count: 1, total_visible_quantity: 2 },
        market_listings: [
          {
            ...listing,
            price_currency_code: discoveryCurrencyCode,
            visible_quantity: 2,
          },
        ],
      })),
    },
  };
}
