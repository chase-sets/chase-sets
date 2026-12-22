import { createHash, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { module as authModule } from "@chase-sets/auth";
import { module as channelsModule, TCGPLAYER_CONNECTOR_REDIRECT_URI } from "@chase-sets/channels";
import { module as identityModule } from "@chase-sets/identity";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createConnectorOAuthService, resolveActorFromRequest } from "@chase-sets/auth/server";
import {
  createChannelsConnectorLivenessSweepRunners,
  isChannelsServices,
  type ChannelsServices,
} from "@chase-sets/channels/server";
import {
  AUTH_SESSION_COOKIE_NAME,
  CHANNEL_CONNECTOR_SCOPE_FAMILY,
  resolveRolePermissions,
} from "@chase-sets/auth-context";
import { createId } from "@chase-sets/primitives/typed-ids";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  bootstrapPlatformControlPlane,
  createPostgresPlatformControlPlane,
} from "@chase-sets/platform-runtime/control-plane";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import {
  createPlatformApiBootstrapTestHarness,
  listingPhotoStorage,
  type PlatformApiTestPools,
} from "./bootstrap-db-test-support";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createInventoryExternalChannelSaleRecorderForPool } from "@chase-sets/inventory/server";
import { parseGlobalPosition, type EventStoreContext } from "@chase-sets/event-core/storage";
import {
  prepareConnectorBoundSettlement,
  connectorSettlementEffects,
  failConnectorSettlementAt,
} from "@chase-sets/channels/test-support";

let pools: PlatformApiTestPools;
let auth: ReturnType<typeof authModule.createServices>;
let app: ReturnType<typeof buildPlatformApiApp>;
let runtime: ReturnType<typeof createPlatformApiHost>;
let connectorFeed: ChannelsServices["connectorFeed"];
let channels: ChannelsServices;
let originContext: EventStoreContext;
let cookie: string;
let accountId: ReturnType<typeof createId<"acc">>;
let userId: ReturnType<typeof createId<"usr">>;
const connectionId = "connector-composed-fixture";
const secretSentinel = "connector-secret-sentinel-";
const verifier = secretSentinel + "v".repeat(50);
const seenSecrets: string[] = [verifier];
let logs: ReturnType<typeof vi.spyOn>[] = [];
function request(path: string, input: unknown, authenticated = false) {
  return app.request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authenticated ? { cookie } : {}),
    },
    body: JSON.stringify(input),
  });
}
function authorize(registration: { client_id: string; redirect_uri: string }, authenticated = true) {
  return app.request(
    `http://localhost/channel-connector/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: registration.client_id,
      redirect_uri: registration.redirect_uri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "connector-state-sentinel",
    })}`,
    { headers: authenticated ? { cookie } : {} },
  );
}
async function pairThroughHttp() {
  const registrationResponse = await request("/channel-connector/oauth/register", {
    redirect_uri: TCGPLAYER_CONNECTOR_REDIRECT_URI,
    token_endpoint_auth_method: "none",
    scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
  });
  expect(registrationResponse.status).toBe(200);
  const registration = await registrationResponse.json();
  const codeResponse = await request(`/api/channels/connections/${connectionId}/connector-pairing/code`, {}, true);
  expect(codeResponse.status).toBe(200);
  const pairing = await codeResponse.json();
  seenSecrets.push(pairing.code);
  const authorizationResponse = await authorize(registration);
  expect(authorizationResponse.status).toBe(302);
  const redirect = new URL(authorizationResponse.headers.get("location")!);
  expect(redirect.origin + redirect.pathname).toBe(TCGPLAYER_CONNECTOR_REDIRECT_URI);
  expect([...redirect.searchParams.keys()].sort()).toEqual(["code", "state"]);
  expect(redirect.searchParams.get("state")).toBe("connector-state-sentinel");
  const authorized = { code: redirect.searchParams.get("code")! };
  seenSecrets.push(authorized.code);
  const tokenResponse = await request("/channel-connector/oauth/token", {
    grant_type: "authorization_code",
    client_id: registration.client_id,
    redirect_uri: registration.redirect_uri,
    code: authorized.code,
    code_verifier: verifier,
  });
  expect(tokenResponse.status).toBe(200);
  const tokens = await tokenResponse.json();
  expect(Object.keys(tokens).sort()).toEqual([
    "access_token",
    "connection_id",
    "expires_in",
    "refresh_token",
    "scope",
    "token_type",
  ]);
  expect(tokens.connection_id).toBe(connectionId);
  seenSecrets.push(tokens.access_token, tokens.refresh_token);
  return { tokens, pairing, registration };
}

describe("connector-mount-gate-isolation / connector-redirect-pin", () => {
  createPlatformApiBootstrapTestHarness(
    "connector_composed_7993",
    (state) => {
      pools = state.pools;
    },
    { activeContextNames: ["auth", "identity", "channels", "inventory"] },
  );
  beforeEach(async () => {
    await bootstrapContextDatabase(authModule, pools.auth);
    await bootstrapContextDatabase(identityModule, pools.identity);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    auth = authModule.createServices(pools.auth, {});
    const oauth = createConnectorOAuthService(() => auth, {
      connectorRedirectUris: [TCGPLAYER_CONNECTOR_REDIRECT_URI],
    });
    runtime = createPlatformApiHost({
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    app = buildPlatformApiApp(runtime, { resolveActor: (request) => resolveActorFromRequest(auth, request) });
    accountId = createId("acc");
    userId = createId("usr");
    const sessionId = createId("ses");
    const context = { tenantId: createId("tnt"), audit: { performedByUserId: userId, forAccountId: accountId } };
    originContext = context;
    await pools.auth.query(
      `INSERT INTO auth_identity_accounts (account_id, name, display_name, account_type, status, updated_at)
       VALUES ($1, '', $2, 'personal', 'active', now())
       ON CONFLICT (account_id) DO NOTHING`,
      [accountId, "Connector test seller"],
    );
    const sellerRole = "owner";
    await pools.auth.query(
      `INSERT INTO auth_identity_user_memberships (membership_id, user_id, account_id, role_key, role_permissions, status)
      VALUES ($1,$2,$3,$4,$5,'active')`,
      [createId("mem"), userId, accountId, sellerRole, JSON.stringify(resolveRolePermissions(sellerRole))],
    );
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await auth.sessions.commandHandler({
      streamId: `auth.session-${sessionId}`,
      command: {
        type: "StartSession",
        sessionId,
        userId,
        accountId,
        availableAccountIds: [accountId],
        authenticationMethod: "passkey",
        expiresAt,
      },
      context,
    });
    const sessionToken = auth.auth.issueOpaqueToken("session_sentinel");
    seenSecrets.push(sessionToken);
    cookie = `${AUTH_SESSION_COOKIE_NAME}=${sessionToken}`;
    await pools.auth.query(
      `INSERT INTO identity_session_tokens (session_id, token_hash, expires_at)
      VALUES ($1,$2,$3)`,
      [sessionId, auth.auth.hashSecret(sessionToken), expiresAt],
    );
    const services = runtime.services.channels;
    if (!isChannelsServices(services)) throw new Error("Channels real composition unavailable");
    connectorFeed = services.connectorFeed;
    channels = services;
    const connections = channelsModule.createServices(pools.channels, {
      connectorOAuth: oauth,
      channelSaleRecorder: createInventoryExternalChannelSaleRecorderForPool(pools.inventory, context),
      setupResolver: {
        resolve: async ({ providerKey, environment }) => ({
          providerKey,
          environment,
          requirements: { credential: "not-required", requiredPolicyKeys: [], binding: "one-or-more-current" },
        }),
      },
      storageLocationAuthority: {
        resolve: async ({ accountId, storageLocationId }) => ({
          accountId,
          storageLocationId,
          revision: 1,
          status: "active",
        }),
      },
    }).connections;
    await connections.connectChannel(
      { accountId, connectionId, providerKey: "tcgplayer" },
      { deploymentEnvironment: "test" },
      context,
    );
    await connections.activateChannelConnection(
      { accountId, connectionId, bindings: [{ storageLocationId: "fixture-location", revision: 1 }] },
      context,
    );
    const foreignAccountId = createId("acc");
    await connections.connectChannel(
      { accountId: foreignAccountId, connectionId: "foreign", providerKey: "fixture-connector" },
      { deploymentEnvironment: "test" },
      { ...context, audit: { ...context.audit, forAccountId: foreignAccountId } },
    );
    logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
  });
  afterEach(async () => {
    try {
      const rows = await pools.channels.query("SELECT * FROM channel_connector_audit");
      const events = await pools.channels.query("SELECT payload, metadata FROM event_store_events");
      const authEvents = await pools.auth.query("SELECT payload, metadata FROM event_store_events");
      const output = JSON.stringify({
        rows: rows.rows,
        events: events.rows,
        authEvents: authEvents.rows,
        logs: inspect(
          logs.flatMap((log) => log.mock.calls),
          { depth: null },
        ),
      });
      for (const secret of seenSecrets) expect(output).not.toContain(secret);
      expect(output).not.toContain(secretSentinel);
      expect(output).not.toContain("agent_grant_id");
    } finally {
      logs.forEach((log) => log.mockRestore());
    }
  });

  async function assertContextFreeBoundSettlement(
    phase: "success" | "run-append" | "projection" | "receipt" | "missing-origin",
  ) {
    const paired = await pairThroughHttp();
    const body = await prepareConnectorBoundSettlement(pools.channels, channels, {
      connectionId,
      pairingId: paired.pairing.pairingId,
      context: originContext,
    });
    if (phase === "missing-origin") {
      await pools.channels.query(
        "DELETE FROM event_store_events WHERE stream_id=$1 AND event_type='channels.tcgplayer-sync-run.composed'",
        [`channels.tcgplayer-sync-run-${body.runSettlement!.runId}`],
      );
    }
    const before = await connectorSettlementEffects(pools.channels);
    const release =
      phase === "success" || phase === "missing-origin" ? null : await failConnectorSettlementAt(pools.channels, phase);
    const report = () =>
      app.request(`http://localhost/channel-connector/oauth/connections/${connectionId}/report`, {
        method: "POST",
        headers: { authorization: `Bearer ${paired.tokens.access_token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const response = await report();
    if (phase === "missing-origin") {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ code: "unavailable" });
      expect(await connectorSettlementEffects(pools.channels)).toEqual(before);
      return;
    }
    if (release) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ code: "unavailable" });
      expect(await connectorSettlementEffects(pools.channels)).toEqual(before);
      await release();
      expect((await report()).status).toBe(200);
    } else {
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("{}");
    }
    const committed = await connectorSettlementEffects(pools.channels);
    expect(committed.e2).toEqual(before.e2);
    expect(committed.e1).not.toEqual(before.e1);
    expect((await channels.tcgplayerCsv.readRun(body.runSettlement!.runId))?.state).toBe("abandoned");
    const events = await pools.channels.query(
      "SELECT tenant_id,performed_by_user_id,for_account_id FROM event_store_events WHERE event_type='channels.tcgplayer-sync-run.transitioned'",
    );
    expect(events.rows).toEqual([
      {
        tenant_id: originContext.tenantId,
        performed_by_user_id: originContext.audit.performedByUserId,
        for_account_id: originContext.audit.forAccountId,
      },
    ]);
    expect((await pools.channels.query("SELECT * FROM channel_outbound_reservation_settlements")).rows).toHaveLength(1);
    const replay = await report();
    expect(replay.status).toBe(200);
    expect(await replay.text()).toBe("{}");
    if (phase === "success") expect([...replay.headers]).toEqual([...response.headers]);
    expect(await connectorSettlementEffects(pools.channels)).toEqual(committed);
  }

  it("connector-context-free-bound-settlement: real composed route/Postgres atomicity at success", async () => {
    await assertContextFreeBoundSettlement("success");
  });

  it("connector-context-free-bound-settlement: real composed route/Postgres atomicity at run-append", async () => {
    await assertContextFreeBoundSettlement("run-append");
  });

  it("connector-context-free-bound-settlement: real composed route/Postgres atomicity at projection", async () => {
    await assertContextFreeBoundSettlement("projection");
  });

  it("connector-context-free-bound-settlement: real composed route/Postgres atomicity at receipt", async () => {
    await assertContextFreeBoundSettlement("receipt");
  });

  it("connector-context-free-bound-settlement: real composed route/Postgres atomicity at missing-origin", async () => {
    await assertContextFreeBoundSettlement("missing-origin");
  });

  async function assertComposedHeartbeat(accessToken: string) {
    const group = runtime.projectionGroups.find(
      (entry) => entry.targetContextName === "channels" && entry.projectionName === "channel-connection-projection",
    );
    if (!group) throw new Error("Missing mounted Channels connection projection");
    await syncProjectionGroup(group);
    // Only the fixture database supplies the scheduler lease; no worker loop or provider is started.
    await bootstrapPlatformControlPlane(pools.channels);
    let beforeWorkerQuery: ((sql: string, values?: readonly unknown[]) => Promise<void>) | undefined;
    const workerPool: PgTransactionalPool = {
      query: pools.channels.query.bind(pools.channels),
      connect: async () => {
        const client = await pools.channels.connect();
        const query: PgQueryable["query"] = async <Row>(sql: string, values?: readonly unknown[]) => {
          await beforeWorkerQuery?.(sql, values);
          return client.query<Row>(sql, values);
        };
        return { query, release: client.release.bind(client) };
      },
    };
    const workerChannels = channelsModule.createServices(createProjectionAwarePool(workerPool), {
      channelSaleRecorder: async () => {
        throw new Error("Heartbeat fixture must not record a sale");
      },
    });
    const [runner] = createChannelsConnectorLivenessSweepRunners({
      services: { channels: workerChannels },
      config: { channelsConnectorLivenessSweepIntervalMs: 1 },
      controlPlane: createPostgresPlatformControlPlane(pools.channels),
    });
    if (runner?.name !== "channels.connector-liveness-sweep") throw new Error("Missing Channels liveness runner");

    const target = { connectionId, accountId };
    const connector = (operation: "claim" | "report" | "ingest", body: unknown = {}) =>
      app.request(`http://localhost/channel-connector/oauth/connections/${connectionId}/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          ...(operation === "claim" ? { "X-Channel-Dispatch-Protocol": "1" } : {}),
        },
        body: JSON.stringify(body),
      });
    const authority = () => connectorFeed.readConnectorLivenessAuthority({ connectionId });
    const health = () => channels.connectionHealth.readConnectionHealth(target);
    const effects = async () =>
      (
        await pools.channels.query(
          `SELECT jsonb_build_object(
          'health', (SELECT to_jsonb(h) FROM channel_connection_health h WHERE connection_id=$1),
          'observations', (SELECT jsonb_agg(to_jsonb(o) ORDER BY reason_code, reason_generation, source_attempt, result_ordinal)
                           FROM channel_health_observations o WHERE connection_id=$1),
          'attention', (SELECT jsonb_agg(to_jsonb(a) ORDER BY reason_code, reason_generation)
                        FROM channel_connection_attention a WHERE connection_id=$1),
          'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY global_position) FROM event_store_events e)
        ) AS effects`,
          [connectionId],
        )
      ).rows;
    const sweep = async (at: number) => {
      vi.setSystemTime(at);
      await pools.channels.query(
        "UPDATE platform_scheduled_runners SET next_run_at=now()-interval '1 minute' WHERE runner_name=$1",
        [runner.name],
      );
      return runner.runOnce();
    };
    const enqueueSyntheticWork = async (channelListingId: string) => {
      const operation = await channels.outboundSync.enqueueDesiredState({
        connectionId,
        channelListingId,
        listingId: `listing-${channelListingId}`,
        operationKind: "publish",
        listingRevision: 1,
        desiredStateSequence: 1,
        desiredStateHash: "1".repeat(64),
        payload: {
          kind: "draft",
          draft: {
            channelListingId,
            listingRevision: 1,
            title: "Synthetic",
            description: "Synthetic heartbeat hold work",
            categoryKey: "category",
            conditionKey: "condition",
            price: { amountMinor: 1_000, currency: "USD" },
            quantity: 1,
            attributes: [],
          },
        },
        envelope: {
          sourceEventId: `event-${channelListingId}`,
          sourceStreamId: `channels.channel-listing-${channelListingId}`,
          sourceStreamVersion: 1,
          sourceGlobalPosition: parseGlobalPosition("1"),
          sourceOccurredAt: new Date().toISOString(),
        },
      });
      if (!operation) throw new Error("Synthetic outbound work was not enqueued");
      return operation.operationId;
    };
    const workStatus = async (operationId: string) =>
      (await channels.outboundSync.readOutboundOperationsByIds({ connectionId, operationIds: [operationId] })).map(
        ({ status }) => status,
      );
    const poll = async (reservedOperationIds: readonly string[] = []) => {
      const response = await connector("claim", { capabilities: ["publish"] });
      expect(response.status).toBe(200);
      const body = await response.json();
      if (reservedOperationIds.length === 0) expect(body.reservation).toBeNull();
      else
        expect(body.reservation.operations.map(({ operationId }: { operationId: string }) => operationId)).toEqual(
          reservedOperationIds,
        );
      expect(Number.isInteger(body.pollWindowSeconds)).toBe(true);
      expect(body.pollWindowSeconds).toBeGreaterThanOrEqual(1);
      expect(body.pollWindowSeconds).toBeLessThanOrEqual(3600);
      const detail = await app.request(`http://localhost/api/channels/connections/${connectionId}/connector-pairing`, {
        headers: { cookie },
      });
      expect(detail.status).toBe(200);
      const { lastSeenAt } = await detail.json();
      expect(lastSeenAt).toBe(new Date().toISOString());
      const due = Date.parse(lastSeenAt) + body.pollWindowSeconds * 1000;
      expect(await authority()).toMatchObject({
        lastSeenAt,
        servedPollWindowSeconds: body.pollWindowSeconds,
        heartbeatDueAt: new Date(due).toISOString(),
      });
      return due;
    };

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await authority()).toMatchObject({ heartbeatRevision: 0, lastSeenAt: null });
      expect(await health()).toMatchObject({ connection: { status: "active" }, systemPaused: false });
      const before = await effects();
      // Synthetic outbound work is claimable through the mounted route while the connection is healthy.
      const claimable = await enqueueSyntheticWork("fixture-claimable-while-healthy");
      // An unfinished inventory switch holds that work through the real host composition. The clock is frozen, so both
      // claims are one heartbeat.
      await pools.inventory.query(
        `INSERT INTO inventory_switch_cutover_baselines
           (account_id, baseline_id, run_id, source, digest, status, old_writer_stopped_at)
         VALUES ($1, $2, $3, 'fixture', $4, 'awaiting-shadow', now())`,
        [accountId, randomUUID(), randomUUID(), "a".repeat(64)],
      );
      await poll();
      expect(await workStatus(claimable)).toEqual(["pending"]);
      await pools.inventory.query("UPDATE inventory_switch_cutover_baselines SET status='active' WHERE account_id=$1", [
        accountId,
      ]);
      const firstDue = await poll([claimable]);
      expect(await workStatus(claimable)).toEqual(["in-flight"]);
      expect(await authority()).toMatchObject({ heartbeatRevision: 1 });
      expect((await sweep(firstDue - 1000)).processed).toBe(0);
      expect(await effects()).toEqual(before);
      expect(await health()).toMatchObject({ connection: { status: "active" }, systemPaused: false });

      let nextDue: number | undefined;
      beforeWorkerQuery = async (sql, values) => {
        if (
          sql === "SELECT stream_id FROM event_store_streams WHERE stream_id=$1 FOR UPDATE" &&
          values?.[0] === `channels.connection-${connectionId}`
        ) {
          // The sweep computed an observation and has not yet taken its write fence.
          beforeWorkerQuery = undefined;
          nextDue = await poll();
        }
      };
      try {
        expect((await sweep(firstDue)).processed).toBe(0);
      } finally {
        beforeWorkerQuery = undefined;
      }
      if (nextDue === undefined) throw new Error("Sweep never reached its post-evaluation write fence");
      expect(nextDue).toBeGreaterThan(firstDue);
      expect(await authority()).toMatchObject({ heartbeatRevision: 2, lastSeenAt: new Date(firstDue).toISOString() });
      expect(await effects()).toEqual(before);
      expect(await health()).toMatchObject({ connection: { status: "active" }, systemPaused: false });
      // Eligible work on its own lane is already queued before the missed poll opens the hold.
      const queued = await enqueueSyntheticWork("fixture-queued-before-hold");

      expect((await sweep(nextDue - 1000)).processed).toBe(0);
      expect(await effects()).toEqual(before);
      expect((await sweep(nextDue)).processed).toBe(1);
      expect(await health()).toMatchObject({ connection: { status: "active" }, systemPaused: true });
      expect(await channels.connectionHealth.listOpenReasonGenerations(target)).toMatchObject([
        { reasonCode: "connector-liveness", state: "failing", generation: 1 },
      ]);
      const events = await pools.channels.query(
        "SELECT payload FROM event_store_events WHERE event_type='channels.connection.health-changed'",
      );
      expect(events.rows).toMatchObject([{ payload: { reasonCode: "connector-liveness", generation: 1 } }]);
      const held = await effects();
      expect((await sweep(nextDue)).processed).toBe(0);
      expect(await effects()).toEqual(held);

      // Membership is intact, so only the hold can withhold the queued work from this mounted claim.
      const outboundBeforeHeldClaim = (await connectorSettlementEffects(pools.channels)).e1;
      await poll();
      expect(await workStatus(queued)).toEqual(["pending"]);
      expect((await connectorSettlementEffects(pools.channels)).e1).toEqual(outboundBeforeHeldClaim);
      expect(await effects()).toEqual(held);

      const heldAuthority = await authority();
      const ingest = async (externalReference: string) => {
        const response = await connector("ingest", {
          inboundKind: "order",
          externalReference,
          payload: { version: 1, records: [{ order: "opaque", revision: 1 }] },
        });
        expect(response.status).toBe(202);
        expect(await response.text()).toBe("{}");
      };
      await ingest("fixture-order-during-hold");
      await pools.auth.query("UPDATE auth_identity_user_memberships SET status='revoked' WHERE user_id=$1", [userId]);
      expect((await connector("claim")).status).toBe(403);
      expect((await connector("report", { reservationId: "cor_absent", outcomes: [] })).status).toBe(403);
      await ingest("fixture-order-without-membership");
      await ingest("fixture-order-without-membership");
      const inbox = await connectorFeed.readAdmittedConnectorInboundEvents({ connectionId, inboundKind: "order" });
      expect(inbox.completeness).toEqual({ kind: "complete", total: 2 });
      expect(await authority()).toEqual(heldAuthority);
      expect(await effects()).toEqual(held);
      // Restore the synthetic membership before the original OAuth revocation control.
      await pools.auth.query("UPDATE auth_identity_user_memberships SET status='active' WHERE user_id=$1", [userId]);
    } finally {
      vi.useRealTimers();
    }
  }

  it("connector-heartbeat-pause-composed: registration and pairing deny principal substitution; a missed poll opens one fenced hold", async () => {
    const paired = await pairThroughHttp();
    const refresh = await request("/channel-connector/oauth/token", {
      grant_type: "refresh_token",
      client_id: paired.registration.client_id,
      refresh_token: paired.tokens.refresh_token,
    });
    expect(refresh.status).toBe(200);
    const refreshed = await refresh.json();
    expect(Object.keys(refreshed).sort()).toEqual([
      "access_token",
      "connection_id",
      "expires_in",
      "refresh_token",
      "scope",
      "token_type",
    ]);
    expect(refreshed.connection_id).toBe(connectionId);
    seenSecrets.push(refreshed.access_token, refreshed.refresh_token);
    Object.assign(paired.tokens, refreshed);
    const sellerOnly = await request("/channel-connector/oauth/token", {}, true);
    expect(sellerOnly.status).toBe(400);
    expect(await sellerOnly.json()).toEqual({ error: "invalid-request" });
    const connectorOnSeller = await app.request(`http://localhost/api/channels/connections/${connectionId}`, {
      headers: { authorization: `Bearer ${paired.tokens.access_token}` },
    });
    expect(connectorOnSeller.status).toBe(401);
    const connectorAndCookie = await app.request(`http://localhost/api/channels/connections/${connectionId}`, {
      headers: { authorization: `Bearer ${paired.tokens.access_token}`, cookie },
    });
    expect(connectorAndCookie.status).toBe(401);
    const noSeller = await request(`/api/channels/connections/${connectionId}/connector-pairing/code`, {});
    expect(noSeller.status).toBe(401);
    await assertComposedHeartbeat(paired.tokens.access_token);
    const revoked = await request("/channel-connector/oauth/revoke", { token: paired.tokens.access_token });
    expect(revoked.status).toBe(200);
    expect(
      await createConnectorOAuthService(() => auth, {
        connectorRedirectUris: [TCGPLAYER_CONNECTOR_REDIRECT_URI],
      }).resolveToken(paired.tokens.access_token),
    ).toBeNull();
  });

  it("connector-feed-audit-completeness: one safe row per success/refusal, verified identities only", async () => {
    await pairThroughHttp();
    const denied = await request(`/api/channels/connections/${connectionId}/connector-pairing/code`, {});
    expect(denied.status).toBe(401);
    const foreign = await request("/api/channels/connections/foreign/connector-pairing/code", {}, true);
    const missing = await request("/api/channels/connections/missing/connector-pairing/code", {}, true);
    expect(foreign.status).toBe(missing.status);
    expect(await foreign.text()).toBe(await missing.text());
    const invalid = await request("/channel-connector/oauth/token", {
      grant_type: "authorization_code",
      code: secretSentinel,
      nested: { secret: secretSentinel },
    });
    expect(invalid.status).toBe(400);
    const rows = await pools.channels.query("SELECT * FROM channel_connector_audit ORDER BY occurred_at");
    expect(rows.rows).toHaveLength(8);
    expect(rows.rows.filter((row) => row.outcome === "accepted")).toHaveLength(4);
    for (const row of rows.rows.filter((row) => row.outcome === "refused")) {
      expect(row.connection_id).toBeNull();
      expect(row.pairing_id).toBeNull();
    }
    const events = await pools.channels.query("SELECT payload, metadata FROM event_store_events");
    const output = JSON.stringify({
      rows: rows.rows,
      events: events.rows,
      logs: inspect(
        logs.flatMap((log) => log.mock.calls),
        { depth: null },
      ),
    });
    for (const secret of seenSecrets) expect(output).not.toContain(secret);
    expect(output).not.toContain(secretSentinel);
    expect(output).not.toContain("agent_grant_id");
  });

  it("classifies raw exceptions without leaking their sentinel into responses, audit, logs or events", async () => {
    const failure = vi.spyOn(connectorFeed, "exchange").mockRejectedValue(new Error(secretSentinel + "raw-exception"));
    try {
      const response = await request("/channel-connector/oauth/token", { code: secretSentinel });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "unavailable" });
      const rows = await pools.channels.query("SELECT * FROM channel_connector_audit");
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({
        route: "token",
        outcome: "refused",
        reason: "unavailable",
        connection_id: null,
        pairing_id: null,
      });
    } finally {
      failure.mockRestore();
    }
  });

  it("audits every OAuth refusal and malformed transport once with unresolved identity", async () => {
    for (const route of ["register", "authorize", "token", "revoke"]) {
      const response =
        route === "authorize"
          ? await app.request("http://localhost/channel-connector/oauth/authorize?unknown=sentinel", {
              headers: { cookie },
            })
          : await request(`/channel-connector/oauth/${route}`, { unknown: { secret: secretSentinel } }, true);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid-request" });
    }
    for (const payload of ["{", JSON.stringify({ code: secretSentinel + "x".repeat(8192) })]) {
      const response = await app.request("http://localhost/channel-connector/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid-request" });
    }
    const rows = await pools.channels.query("SELECT * FROM channel_connector_audit");
    expect(rows.rows).toHaveLength(6);
    for (const row of rows.rows)
      expect(row).toMatchObject({
        outcome: "refused",
        reason: "invalid-request",
        connection_id: null,
        pairing_id: null,
      });
    for (const route of ["register", "authorize", "revoke"])
      expect(rows.rows.filter((row) => row.route === route)).toHaveLength(1);
    expect(rows.rows.filter((row) => row.route === "token")).toHaveLength(3);

    // connector-redirect-pin: real composition must apply the pin before any seller/code lookup.
    const callback = TCGPLAYER_CONNECTOR_REDIRECT_URI;
    const registration = await (
      await request("/channel-connector/oauth/register", {
        redirect_uri: callback,
        scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
        token_endpoint_auth_method: "none",
      })
    ).json();
    const generated = await (
      await request(`/api/channels/connections/${connectionId}/connector-pairing/code`, {}, true)
    ).json();
    seenSecrets.push(generated.code);
    const valid = new URLSearchParams({
      response_type: "code",
      client_id: registration.client_id,
      redirect_uri: callback,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "state-sentinel",
    });
    for (const redirect_uri of [
      "https://connector.example/callback",
      callback + "/",
      callback + "?extra=1",
      callback + "#fragment",
      callback.replace("https://", "HTTPS://"),
      callback.replace("/ucp/", "/%75cp/"),
      callback.replace(".org/", ".org:443/"),
    ]) {
      const refused = await request("/channel-connector/oauth/register", {
        redirect_uri,
        scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
        token_endpoint_auth_method: "none",
      });
      expect(refused.status).toBe(400);
      expect(refused.headers.get("location")).toBeNull();
      const query = new URLSearchParams(valid);
      query.set("redirect_uri", redirect_uri);
      const authorization = await app.request(`http://localhost/channel-connector/oauth/authorize?${query}`, {
        headers: { cookie },
      });
      expect(authorization.status).toBe(400);
      expect(authorization.headers.get("location")).toBeNull();
    }
    const invalidQueries = [
      new URLSearchParams([...valid, ["unknown", "sentinel"]]),
      new URLSearchParams([...valid, ["state", "duplicate"]]),
    ];
    for (const key of [...valid.keys()]) {
      const missing = new URLSearchParams(valid);
      missing.delete(key);
      invalidQueries.push(missing);
      const duplicate = new URLSearchParams(valid);
      duplicate.append(key, valid.get(key)!);
      invalidQueries.push(duplicate);
    }
    for (const [key, value] of [
      ["response_type", "token"],
      ["client_id", "missing-client"],
      ["state", ""],
      ["state", "bad state"],
      ["state", "s".repeat(513)],
      ["code_challenge_method", "plain"],
      ["code_challenge", "x".repeat(42)],
      ["code_challenge", "x".repeat(42) + "."],
    ]) {
      const query = new URLSearchParams(valid);
      query.set(key!, value!);
      invalidQueries.push(query);
    }
    for (const query of invalidQueries) {
      const response = await app.request(`http://localhost/channel-connector/oauth/authorize?${query}`, {
        headers: { cookie },
      });
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid-request" });
    }
    const beforePost = await pools.channels.query("SELECT pairing_id, state, revision FROM channel_connector_pairings");
    const head = await app.request(`http://localhost/channel-connector/oauth/authorize?${valid}`, {
      method: "HEAD",
      headers: { cookie },
    });
    expect(head.status).toBe(405);
    expect(head.headers.get("location")).toBeNull();
    const removed = await request(
      "/channel-connector/oauth/authorize",
      {
        pairing_code: generated.code,
        client_id: registration.client_id,
        redirect_uri: callback,
        code_challenge: valid.get("code_challenge"),
        code_challenge_method: "S256",
      },
      true,
    );
    expect(removed.status).toBe(404);
    expect(removed.headers.get("location")).toBeNull();
    expect(
      (await pools.channels.query("SELECT pairing_id, state, revision FROM channel_connector_pairings")).rows,
    ).toEqual(beforePost.rows);
    expect((await pools.auth.query("SELECT * FROM auth_connector_grants")).rows).toHaveLength(0);
    const accepted = await authorize(registration);
    expect(accepted.status).toBe(302);
    expect(new URL(accepted.headers.get("location")!).searchParams.has("code")).toBe(true);
  });

  it("audits detail, unpair, repeat cleanup and refused authorize/revoke without trusting route identity", async () => {
    const paired = await pairThroughHttp();
    const detail = await app.request(`http://localhost/api/channels/connections/${connectionId}/connector-pairing`, {
      headers: { cookie },
    });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ state: "paired", lastSeenAt: null });
    const unauthorized = await authorize(paired.registration, false);
    expect(unauthorized.status).toBe(302);
    expect(Object.fromEntries(new URL(unauthorized.headers.get("location")!).searchParams)).toEqual({
      error: "access_denied",
      state: "connector-state-sentinel",
      error_description: "authorization_refused",
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const unpaired = await request(
        `/api/channels/connections/${connectionId}/connector-pairing/unpair`,
        { pairingId: paired.pairing.pairingId, revision: 2 },
        true,
      );
      expect(unpaired.status).toBe(200);
    }
    const revoke = await request("/channel-connector/oauth/revoke", { token: paired.tokens.access_token });
    expect(revoke.status).toBe(400);
    expect(await revoke.json()).toEqual({ error: "invalid-credential" });
    const rows = await pools.channels.query("SELECT * FROM channel_connector_audit");
    expect(rows.rows).toHaveLength(9);
    expect(rows.rows.filter((row) => row.route === "unpair")).toHaveLength(2);
    for (const row of rows.rows.filter((row) => row.route === "unpair" || row.route === "pairing-read")) {
      expect(row.connection_id).toBe(connectionId);
      expect(row.pairing_id).toBe(paired.pairing.pairingId);
    }
  });
});
