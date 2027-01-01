import { describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  drainContextRuntime,
  drainLocalProjectionHandlerSets,
  refreshProjectionReplaySummary,
  SCHEMA_MIGRATIONS_TABLE,
} from "@chase-sets/bounded-context-runtime";
import { module as authModule } from "@chase-sets/auth";
import { resolveActorFromRequest } from "@chase-sets/auth/server";
import { AUTH_SESSION_COOKIE_NAME, resolveRolePermissions } from "@chase-sets/auth-context";
import { module as identityModule } from "@chase-sets/identity";
import { resolveOfferPaymentEnforcement, type MarketplaceServices } from "@chase-sets/marketplace/server";
import { module as paymentsModule } from "@chase-sets/payments";
import { cardAuthenticationPolicy } from "@chase-sets/payments/server";
import { getApiHostSeedOrder, nonProductionDataProfiles, seedApiHostIfEmpty } from "@chase-sets/platform-runtime/api";
import { withoutNativeHostProjections } from "@chase-sets/platform-runtime/native-host-projections";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createId } from "@chase-sets/primitives/typed-ids";
import { productMeasurePublicationCompleted } from "@chase-sets/product-measures";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import type { PlatformApiContextName } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import {
  createPlatformApiBootstrapTestHarness,
  listingPhotoStorage,
  requireCatalogContext,
} from "./bootstrap-db-test-support";
import type { PlatformApiTestPools } from "./bootstrap-db-test-support";

const testProjectionGroupLeasePort = {
  runWithLease: async <T>(_group: unknown, _signal: AbortSignal | undefined, work: (context: never) => Promise<T>) =>
    work(undefined as never),
};

let databaseUrls: Readonly<Record<PlatformApiContextName, string>>;
let pools: PlatformApiTestPools;
createPlatformApiBootstrapTestHarness("platform_api_bootstrap_scenario", (state) => {
  databaseUrls = state.databaseUrls;
  pools = state.pools;
});

describe("platform api bootstrap scenario", () => {
  it("exposes the Offer payment consent policy in the console without enabling enforcement on revision", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        deploymentEnvironment: "staging",
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const marketplaceContext = runtime.mountedContexts.find((context) => context.contextName === "marketplace");
    if (!marketplaceContext) throw new Error("Expected Marketplace to be mounted in the public profile.");
    await bootstrapContextDatabase(marketplaceContext.module, marketplaceContext.pool);
    const platformAdmin: ResolvedActor = {
      sessionId: "ses_offer_payment_consent_admin",
      tenantId: "tnt_platform",
      userId: "usr_offer_payment_consent_admin",
      accountId: "acc_offer_payment_consent_admin",
      membershipId: "mem_offer_payment_consent_admin",
      roleKey: "platform-admin",
      permissions: ["platform-policy.view", "platform-policy.manage"],
    };
    const app = buildPlatformApiApp(runtime, { runtimeProfile: "public", resolveActor: async () => platformAdmin });
    const services = runtime.services.marketplace as MarketplaceServices;
    const detailPath = "/api/platform/policy-console/marketplace.offer-payment-consent";
    expect(services.deploymentEnvironment).toBe("staging");
    const initialDetail = await app.request(detailPath);
    expect(initialDetail.status).toBe(200);
    await expect(initialDetail.json()).resolves.toMatchObject({
      current: { source: "fallback", value: { approvedConsentVersion: null } },
    });

    const value = { approvedConsentVersion: "offer-automatic-charge-v1" };
    const revision = await app.request(`${detailPath}/revisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value, status: "active", effectiveFrom: "2026-01-01T00:00:00.000Z" }),
    });
    expect(revision.status).toBe(201);
    await expect(revision.json()).resolves.toMatchObject({ version: 1, scheduled: false });
    await drainLocalProjectionHandlerSets("marketplace", pools.marketplace, services.policies.projectors);

    const detail = await app.request(detailPath);
    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({ current: { source: "policy", value } });
    await expect(resolveOfferPaymentEnforcement(services.policies.consentActivation)).resolves.toMatchObject({
      version: null,
      snapshot: { status: "never-activated", authorityVersion: 0 },
    });

    // The Card Authentication Policy has no route of its own: the console is its only authoring path.
    const paymentsContext = runtime.mountedContexts.find((context) => context.contextName === "payments");
    if (!paymentsContext) throw new Error("Expected Payments to be mounted in the public profile.");
    await bootstrapContextDatabase(paymentsContext.module, paymentsContext.pool);
    const paymentsServices = runtime.services.payments as ReturnType<typeof paymentsModule.createServices>;
    const cardAuthenticationPath = `/api/platform/policy-console/${cardAuthenticationPolicy.policyKey}`;
    const initialCardAuthentication = await app.request(cardAuthenticationPath);
    expect(initialCardAuthentication.status).toBe(200);
    await expect(initialCardAuthentication.json()).resolves.toMatchObject({
      current: { source: "fallback", value: cardAuthenticationPolicy.defaultValue },
    });
    await expect(paymentsServices.policies.resolvePolicy(cardAuthenticationPolicy)).resolves.toMatchObject({
      source: "fallback",
      value: cardAuthenticationPolicy.defaultValue,
    });

    const cardAuthenticationAmounts = { highPaymentAmount: "150.00", highSellerExposureAmount: "400.00" };
    const cardAuthenticationRevision = await app.request(`${cardAuthenticationPath}/revisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        value: cardAuthenticationAmounts,
        status: "active",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
      }),
    });
    expect(cardAuthenticationRevision.status).toBe(201);
    await expect(cardAuthenticationRevision.json()).resolves.toMatchObject({ version: 1, scheduled: false });
    await drainLocalProjectionHandlerSets("payments", pools.payments, paymentsServices.policies.projectors);

    const revisedCardAuthentication = await app.request(cardAuthenticationPath);
    expect(revisedCardAuthentication.status).toBe(200);
    await expect(revisedCardAuthentication.json()).resolves.toMatchObject({
      current: { source: "policy", value: cardAuthenticationAmounts },
    });
    await expect(paymentsServices.policies.resolvePolicy(cardAuthenticationPolicy)).resolves.toMatchObject({
      source: "policy",
      value: cardAuthenticationAmounts,
    });
  });

  it("boots with context-owned pools and replays cross-context projections", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });

    expect(pools.auth).not.toBe(pools.identity);

    await seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, {
      projectionGroupLeasePort: testProjectionGroupLeasePort,
      enabledDataProfiles: nonProductionDataProfiles,
      environmentName: null,
    });

    const seedOrder = getApiHostSeedOrder(apiContextRegistry, "platform-api");
    expect(seedOrder.indexOf("identity")).toBeLessThan(seedOrder.indexOf("auth"));

    const replaySummary = await refreshProjectionReplaySummary(runtime, {
      contextName: "auth",
    });
    const authReplayContext = replaySummary.contexts.find((context) => context.contextName === "auth");
    const authUsers = await pools.auth.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM auth_identity_users",
    );
    const identityTablesInAuth = await pools.auth.query<Readonly<{ relation_name: string | null }>>(
      "SELECT to_regclass('public.identity_user_pages') AS relation_name",
    );
    const publishedMarketplaceSalesFeeSchedules = await pools["commercial-terms"].query<
      Readonly<{
        count: string;
        percentage_bps: string;
        fixed_amount: string;
        cap_amount: string;
      }>
    >(
      `SELECT
         COUNT(*) AS count,
         MAX(value->>'marketplaceSalesFeePercentageBps') AS percentage_bps,
         MAX(value->>'marketplaceSalesFeeFixedAmount') AS fixed_amount,
         MAX(value->>'marketplaceSalesFeeCapAmount') AS cap_amount
       FROM platform_policy_documents
       WHERE policy_key = 'commercial-terms.marketplace-sales-fee-schedule'
         AND status = 'active'`,
    );
    const commercialTermsAgreements = await pools["commercial-terms"].query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM platform_policy_documents WHERE policy_key LIKE 'commercial-terms.agreement.%'",
    );
    const seededCatalogItems = await pools.catalog.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM catalog_items",
    );
    const seededPublishedDisplayTemplates = await pools.catalog.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM catalog_display_templates WHERE status = 'active'",
    );
    const seededListingsWithTerms = await pools.marketplace.query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM marketplace_listing_pages
       WHERE marketplace_sales_fee_unit_amount IS NOT NULL
         AND seller_net_unit_amount IS NOT NULL
         AND terms_schedule_id IS NOT NULL
         AND terms_resolved_at IS NOT NULL`,
    );
    const seededOrdersWithTerms = await pools.ordering.query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM ordering_order_pages
       WHERE marketplace_sales_fee_amount IS NOT NULL
         AND seller_net_amount IS NOT NULL
         AND terms_schedule_id IS NOT NULL
         AND terms_resolved_at IS NOT NULL`,
    );
    const orderingOrderCreatedEvents = await pools.ordering.query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE event_type = 'ordering.order.created'`,
    );
    const fulfillmentDeliveredEvents = await pools.fulfillment.query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE event_type = 'fulfillment.shipment.delivered'`,
    );
    const reputationReviews = await pools.marketplace.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM marketplace_review_pages",
    );
    expect(authReplayContext?.requiredGroups).toBeGreaterThan(0);
    expect(authReplayContext?.caughtUpGroups).toBe(authReplayContext?.totalGroups);
    expect(Number(authUsers.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(identityTablesInAuth.rows[0]?.relation_name).toBeNull();
    expect(publishedMarketplaceSalesFeeSchedules.rows[0]).toEqual({
      count: "1",
      percentage_bps: "299",
      fixed_amount: "0.00",
      cap_amount: "25.00",
    });
    expect(Number(commercialTermsAgreements.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
    expect(Number(seededCatalogItems.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(seededPublishedDisplayTemplates.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(seededListingsWithTerms.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(seededOrdersWithTerms.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(orderingOrderCreatedEvents.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(fulfillmentDeliveredEvents.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(reputationReviews.rows[0]?.count ?? 0)).toBeGreaterThan(0);

    // The scenario seed resolved every Catalog Item. The Product Measure reaction caught up on the same items
    // during bootstrap, and neither that catch-up nor a further drain may publish equal measures again.
    // The native Discovery host's groups are left to it, as the seed drain leaves them.
    await drainContextRuntime(withoutNativeHostProjections(runtime));
    const measurePublications = await pools.catalog.query<Readonly<{ catalog_item_id: string; publications: string }>>(
      `SELECT item.catalog_item_id,
              COUNT(event.event_id) FILTER (WHERE event.event_type = ANY($1::text[])) AS publications
       FROM catalog_items AS item
       LEFT JOIN event_store_events AS event
         ON event.stream_id = 'catalog.product-measures-' || item.catalog_item_id
       GROUP BY item.catalog_item_id
       ORDER BY item.catalog_item_id`,
      [["catalog.catalog-item.product-measures-resolved", productMeasurePublicationCompleted]],
    );
    const measureReaction = await pools.catalog.query<Readonly<{ caught_up: boolean }>>(
      `SELECT checkpoint.last_global_position >= (
                SELECT MAX(global_position)
                FROM event_store_events
                WHERE event_type = 'catalog.catalog-item.published'
              ) AS caught_up
       FROM event_subscription_checkpoints AS checkpoint
       WHERE checkpoint.projection_name = 'catalog-product-measure-resolution'`,
    );
    expect(measurePublications.rows.length).toBeGreaterThan(0);
    expect(measurePublications.rows.filter((row) => Number(row.publications) !== 1)).toEqual([]);
    expect(measureReaction.rows).toEqual([{ caught_up: true }]);
  }, 300_000);

  it("revokes agent-owned saved instruments through the composed OAuth route with a valid audit context", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const requiredContexts = runtime.mountedContexts.filter(
      (context) => context.contextName === "identity" || context.contextName === "payments",
    );
    expect(requiredContexts.map((context) => context.contextName).sort()).toEqual(["identity", "payments"]);
    await Promise.all(requiredContexts.map((context) => bootstrapContextDatabase(context.module, context.pool)));

    const accountId = "acc_oauth_revoke";
    const agentGrantId = "lpa_oauth_revoke";
    const identityServices = runtime.services.identity as ReturnType<typeof identityModule.createServices>;
    const paymentsServices = runtime.services.payments as ReturnType<typeof paymentsModule.createServices>;
    await identityServices.linkedPlatformAuthorizations.grant({
      authorizationId: agentGrantId,
      platformProfileUrl: "https://agent.example/.well-known/ucp",
      clientId: "oauth-revoke-client",
      userId: "usr_oauth_revoke",
      accountId,
      scopes: ["dev.ucp.shopping.checkout:manage"],
      accessTokenHash: "hash:oauth-revoke-access",
      refreshTokenHash: "hash:oauth-revoke-refresh",
      accessTokenExpiresAt: "2026-07-20T22:00:00.000Z",
      refreshTokenExpiresAt: "2026-08-20T22:00:00.000Z",
      grantedAt: "2026-07-20T21:00:00.000Z",
    });
    await paymentsServices.pool.query(
      `INSERT INTO payments_saved_checkout_instruments (
         instrument_id,
         account_id,
         agent_grant_id,
         payment_method_category,
         provider,
         provider_customer_reference,
         provider_reference,
         display_label,
         confirmation_experience,
         readiness,
         is_default
       ) VALUES ($1, $2, $3, 'card', 'stripe', $4, $5, 'Visa ending in 4242', 'off-session-token', 'ready', true)`,
      ["sci_oauth_revoke", accountId, agentGrantId, "cus_oauth_revoke", "pm_oauth_revoke"],
    );

    const revokingActor: ResolvedActor = {
      sessionId: "sess_oauth_revoke",
      tenantId: "tnt_customer",
      userId: "usr_oauth_revoke",
      accountId,
      membershipId: "mem_oauth_revoke",
      roleKey: "owner",
      permissions: ["security.manage"],
    };
    const app = buildPlatformApiApp(runtime, {
      resolveActor: async () => revokingActor,
    });
    const response = await app.request(`/ucp/oauth/authorizations/${agentGrantId}/revoke`, { method: "POST" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ revoked: true });
    const events = await paymentsServices.pool.query<
      Readonly<{
        tenant_id: string;
        performed_by_user_id: string;
        for_account_id: string;
        payload: { savedCheckoutInstruments: readonly { instrumentId: string; readiness: string }[] };
      }>
    >(
      `SELECT tenant_id, performed_by_user_id, for_account_id, payload
       FROM event_store_events
       WHERE stream_id = $1
         AND event_type = 'payments.checkout-affordances-published'`,
      [`payments.checkout-affordances-${accountId}`],
    );
    expect(events.rows).toEqual([
      {
        tenant_id: "tnt_identity",
        performed_by_user_id: "usr_identity_system",
        for_account_id: accountId,
        payload: expect.objectContaining({
          savedCheckoutInstruments: [
            expect.objectContaining({ instrumentId: "sci_oauth_revoke", readiness: "removed" }),
          ],
        }),
      },
    ]);
  }, 60_000);

  it("signs a person out through the composed host by their own session token, whether or not they can still act", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const requiredContexts = runtime.mountedContexts.filter((context) =>
      ["auth", "identity", "marketplace"].includes(context.contextName),
    );
    expect(requiredContexts).toHaveLength(3);
    for (const context of requiredContexts) await bootstrapContextDatabase(context.module, context.pool);
    const auth = runtime.services.auth as ReturnType<typeof authModule.createServices>;
    const { linkedPlatformAuthorizations } = runtime.services.identity as ReturnType<
      typeof identityModule.createServices
    >;
    const app = buildPlatformApiApp(runtime, {
      runtimeProfile: "public",
      resolveActor: (request) => resolveActorFromRequest(auth, request, { linkedPlatformAuthorizations }),
    });
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();

    async function signedInPerson() {
      const person = { userId: createId("usr"), accountId: createId("acc"), sessionId: createId("ses") };
      await pools.auth.query(
        `INSERT INTO auth_identity_accounts (account_id, name, display_name, account_type, status, updated_at)
         VALUES ($1, '', 'Sign-out test', 'personal', 'active', now())
         ON CONFLICT (account_id) DO NOTHING`,
        [person.accountId],
      );
      await pools.auth.query(
        `INSERT INTO auth_identity_user_memberships (membership_id, user_id, account_id, role_key, role_permissions, status)
         VALUES ($1, $2, $3, 'owner', $4, 'active')`,
        [createId("mem"), person.userId, person.accountId, JSON.stringify(resolveRolePermissions("owner"))],
      );
      await auth.sessions.commandHandler({
        streamId: `auth.session-${person.sessionId}`,
        command: {
          type: "StartSession",
          ...person,
          availableAccountIds: [person.accountId],
          authenticationMethod: "passkey",
          expiresAt: inAnHour,
        },
        context: {
          tenantId: createId("tnt"),
          audit: { performedByUserId: person.userId, forAccountId: person.accountId },
        },
      });
      const token = auth.auth.issueOpaqueToken("session_sign_out");
      await pools.auth.query(
        "INSERT INTO identity_session_tokens (session_id, token_hash, expires_at) VALUES ($1, $2, $3)",
        [person.sessionId, auth.auth.hashSecret(token), inAnHour],
      );
      return { ...person, headers: { cookie: `${AUTH_SESSION_COOKIE_NAME}=${token}` } };
    }
    const signOut = (headers: Readonly<Record<string, string>> = {}) =>
      app.request("/api/auth/sign-out", { method: "POST", headers });
    const endings = async (sessionId: string) =>
      (
        await pools.auth.query(
          `SELECT performed_by_user_id, for_account_id FROM event_store_events
           WHERE stream_id = $1 AND event_type = 'auth.session.revoked'`,
          [`auth.session-${sessionId}`],
        )
      ).rows;

    const active = await signedInPerson();
    const agentToken = "ucp_at_sign_out_test";
    await linkedPlatformAuthorizations.grant({
      authorizationId: "lpa_sign_out",
      platformProfileUrl: "https://agent.example/.well-known/ucp",
      clientId: "sign-out-client",
      userId: active.userId,
      accountId: active.accountId,
      scopes: ["dev.ucp.shopping.checkout:manage"],
      accessTokenHash: auth.auth.hashSecret(agentToken),
      refreshTokenHash: "hash:sign-out-refresh",
      accessTokenExpiresAt: inAnHour,
      refreshTokenExpiresAt: inAnHour,
      grantedAt: new Date().toISOString(),
    });
    const agent = { authorization: `Bearer ${agentToken}` };
    const agentSession = await app.request("/api/auth/session", { headers: agent });
    expect(agentSession.status).toBe(200);
    await expect(agentSession.json()).resolves.toMatchObject({ actor: { agentGrant: { grantId: "lpa_sign_out" } } });

    expect((await signOut()).status).toBe(401);
    expect((await signOut(agent)).status).toBe(401);
    expect((await signOut({ ...agent, ...active.headers })).status).toBe(401);
    await expect(endings(active.sessionId)).resolves.toEqual([]);

    const ended = await signedInPerson();
    await pools.auth.query("UPDATE auth_identity_user_memberships SET status = 'revoked' WHERE user_id = $1", [
      ended.userId,
    ]);
    expect((await app.request("/api/auth/session", { headers: ended.headers })).status).toBe(401);

    for (const person of [active, ended]) {
      const response = await signOut(person.headers);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ id: person.sessionId, status: "revoked" });
      await expect(endings(person.sessionId)).resolves.toEqual([
        { performed_by_user_id: person.userId, for_account_id: person.accountId },
      ]);
      expect((await signOut(person.headers)).status).toBe(401);
      await expect(endings(person.sessionId)).resolves.toHaveLength(1);
    }
  }, 120_000);

  it("records context schema migrations once during concurrent bootstrap", async () => {
    const catalogContext = requireCatalogContext();

    await Promise.all([
      bootstrapContextDatabase(catalogContext.module, pools.catalog),
      bootstrapContextDatabase(catalogContext.module, pools.catalog),
    ]);

    const migrations = await pools.catalog.query<Readonly<{ migration_id: string }>>(
      `SELECT migration_id
       FROM ${SCHEMA_MIGRATIONS_TABLE}
       ORDER BY migration_id ASC`,
    );
    const migrationIds = migrations.rows.map((row) => row.migration_id);
    const expectedMigrationIds = [
      "20260628_event_store_context_columns_backfill",
      "20260628_event_store_events_concurrent_indexes",
      "20260710_event_store_write_hot_fillfactor",
      "20260710_projection_recovery_marker_backfill",
      "20261015_subscription_reaction_output_positions",
      "20261022_configuration_epoch_closure",
      "20261028_owner_stream_reservations",
      "20261228_event_store_redundant_indexes",
      "20261228_event_store_table_upgrades",
      "20261230_end_abandoned_statements",
      "20270101_event_store_unneeded_indexes",
      ...(catalogContext.module.schemaMigrations ?? []).map((migration) => migration.migrationId),
    ].sort();

    expect(expectedMigrationIds).toHaveLength(new Set(expectedMigrationIds).size);
    expect(migrationIds).toHaveLength(new Set(migrationIds).size);
    expect(migrationIds).toEqual(expectedMigrationIds);

    await bootstrapContextDatabase(catalogContext.module, pools.catalog);
    const migrationsAfterThirdBoot = await pools.catalog.query<Readonly<{ migration_id: string }>>(
      `SELECT migration_id
       FROM ${SCHEMA_MIGRATIONS_TABLE}
       ORDER BY migration_id ASC`,
    );

    expect(migrationsAfterThirdBoot.rows.map((row) => row.migration_id)).toEqual(migrationIds);
  }, 120_000);
});
