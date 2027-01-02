import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as authModule } from "@chase-sets/auth";
import { createConnectorOAuthService, createMountedConnectorPairingRevocation } from "@chase-sets/auth/server";
import { CHANNEL_CONNECTOR_SCOPE_FAMILY, resolveRolePermissions } from "@chase-sets/auth-context";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { module as channelsModule } from "../../../index";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import type { MarketplaceChannelInboundClampCapability } from "../../../support/request-support/marketplace-channel-inbound-clamp";
import { channelHealthPolicy } from "../../connection-health/domain/policy";
import {
  channelHealthReasons,
  type ChannelHealthPolicy,
  type ChannelHealthReason,
} from "../../connection-health/domain/contracts";
import { healthDigest } from "../../connection-health/domain/identity";
import type { EnqueueOutboundOperation } from "../../outbound-sync/domain/contracts";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import { setSaleAbsorption } from "../../tcgplayer-orders/read-model/absorption";
import { deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import type { ChannelListingDesiredStateChangedData } from "../../listing-composition/domain/contracts";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { buildChannelOutboundOperationReactionHandlers } from "../../outbound-sync/integrations/listing-composition";
import { createConnectorTransportRoutes, type ConnectorTransportRouteServices } from "../api/transport-routes";
import { connectorTransportPolicy, type ConnectorPolicy } from "../domain/policy";
import type { ChannelSkuReadPort } from "../domain/sku-reads";
import { channelOutboundKillSwitchPolicy } from "../../reconciliation/domain/policy";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for connector transport DB tests.");
export const describeDb = baseUrl ? describe : describe.skip;
export const transportContext: EventStoreContext = {
  tenantId: "tnt_transport",
  audit: { performedByUserId: "usr_transport", forAccountId: "acc_transport" },
};
export const seller = {
  userId: transportContext.audit.performedByUserId,
  accountId: transportContext.audit.forAccountId,
  permissions: ["channels.manage", "channels.view"],
};
export const target = { accountId: seller.accountId, connectionId: "connection_transport" };
export function transportDatabase(
  suffix: string,
  hostPorts: Readonly<{
    resolveTcgplayerOrderPullAuthority?: () => Promise<unknown>;
    readChannelHealthHold?: (connectionId: string) => Promise<boolean>;
    channelSkuReads?: ChannelSkuReadPort;
  }> = {},
) {
  let snapshots: MultiContextTestSnapshots<"channels" | "auth"> | undefined;
  let pools: Readonly<Record<"channels" | "auth", PgTransactionalPool>>;
  let channelsUrl: string;
  const singleConnectionPools: PgTransactionalPool[] = [];
  let auth: ReturnType<typeof authModule.createServices>;
  let oauth: ReturnType<typeof createConnectorOAuthService>;
  let services: ReturnType<typeof channelsModule.createServices>;
  let token: string;
  let pairingId: string;
  let refresh: () => Promise<string>;
  const marketplaceChannelInboundClamp: MarketplaceChannelInboundClampCapability = {
    kind: "available",
    port: {
      engage: async ({ listingIds }) => ({
        kind: "engaged",
        requestedListingCount: listingIds.length,
        affectedListingCount: listingIds.length,
        clampedListingCount: listingIds.length,
        recoveryListingCount: 0,
      }),
      recover: async ({ listingIds }) => ({
        kind: "released",
        examinedListingCount: listingIds.length,
        releasedListingCount: listingIds.length,
        retainedListingCount: 0,
        recoveryListingCount: 0,
        heldListingCount: 0,
      }),
    },
  };
  const ports = {
    marketplaceChannelInboundClamp,
    setupResolver: {
      resolve: async ({
        providerKey,
        environment,
      }: {
        providerKey: string;
        environment: "sandbox" | "production";
      }) => ({
        providerKey,
        environment,
        requirements: {
          credential: "not-required" as const,
          requiredPolicyKeys: [],
          binding: "one-or-more-current" as const,
        },
      }),
    },
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }: { accountId: string; storageLocationId: string }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active" as const,
      }),
    },
    channelSaleRecorder: async (): Promise<never> => {
      throw new Error("transport-must-not-record-sales");
    },
  };
  function restart() {
    services = channelsModule.createServices(pools.channels, { ...ports, ...hostPorts, connectorOAuth: oauth });
    return services;
  }
  // A one-connection client pool stands in for a size-1 PgBouncer transaction pool: a second checkout while the
  // first connection is held can only wait, so a path that nests checkouts fails on the acquisition timeout.
  // The worker's host can only end pairings; it holds no connector service.
  function singleConnectionServices(host: "api" | "worker" = "api") {
    const pool = createPgPool(channelsUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    singleConnectionPools.push(pool);
    return {
      pool,
      services: channelsModule.createServices(pool, {
        ...ports,
        ...hostPorts,
        ...(host === "api"
          ? { connectorOAuth: oauth }
          : { connectorPairingRevocation: createMountedConnectorPairingRevocation(() => auth) }),
      }),
    };
  }
  async function projectConnection(connectionId = target.connectionId) {
    const store = createPostgresEventStore({ pool: pools.channels });
    const handlers = buildChannelConnectionProjectionHandlers(pools.channels);
    const facts = buildChannelConnectionFactsProjectionHandlers(pools.channels);
    const events = await store.readStream({ streamId: `channels.connection-${connectionId}` });
    for (const event of events) {
      const handler = handlers[event.eventType];
      if (handler) await handler(toTransportEvent(event));
      const fact = facts[event.eventType];
      if (fact) await fact(toTransportEvent(event));
    }
  }
  async function connection(connectionId = target.connectionId, accountId = target.accountId) {
    const query = { connectionId, accountId };
    await services.connections.connectChannel(
      { ...query, providerKey: "tcgplayer" },
      { deploymentEnvironment: "test" },
      transportContext,
    );
    await services.connections.activateChannelConnection(
      { ...query, bindings: [{ storageLocationId: "location_transport", revision: 1 }] },
      transportContext,
    );
    await projectConnection(connectionId);
    return query;
  }
  async function observation(
    connectionId: string,
    reasonCode: Exclude<ChannelHealthReason, "connector-liveness">,
    outcome: "success" | "failure",
    attempt = 1,
  ) {
    const query = { ...target, connectionId };
    const health = (await services.connectionHealth.readConnectionHealth(query)).health;
    return services.connectionHealth.submitObservation(
      {
        schemaVersion: "ChannelHealthObservation/v1",
        connectionId,
        reasonCode,
        sourceKind: reasonCode === "drift" ? "channel-reconciliation" : reasonCode,
        sourceWorkId: healthDigest(["transport-fixture", connectionId, reasonCode, outcome, attempt]),
        sourceAttempt: attempt,
        resultOrdinal: 1,
        policyRevision: health.policyRevision,
        evaluationGeneration: health.evaluationGeneration,
        fingerprint: healthDigest(reasonCode),
        outcome,
        occurredAt: new Date().toISOString(),
      },
      transportContext,
    );
  }
  async function healthy(connectionId = target.connectionId) {
    for (const reason of channelHealthReasons)
      if (reason !== "connector-liveness") await observation(connectionId, reason, "success");
  }
  async function pair(connectionId = target.connectionId) {
    const registration = await oauth.register({
      redirect_uri: "https://connector.example/callback",
      token_endpoint_auth_method: "none",
      scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
    });
    const pairing = await services.connectorFeed.createPairingCode({ ...target, connectionId }, seller);
    const verifier = "transport-secret-sentinel-" + "v".repeat(50);
    const authorized = await services.connectorFeed.authorizePairing(
      {
        client_id: registration.client_id,
        redirect_uri: registration.redirect_uri,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      },
      seller,
    );
    let exchanged = await services.connectorFeed.exchange({
      grant_type: "authorization_code",
      client_id: registration.client_id,
      redirect_uri: registration.redirect_uri,
      code: authorized.code,
      code_verifier: verifier,
    });
    return {
      token: exchanged.access_token,
      pairingId: pairing.pairingId,
      async refresh() {
        exchanged = await services.connectorFeed.exchange({
          grant_type: "refresh_token",
          client_id: registration.client_id,
          refresh_token: exchanged.refresh_token,
        });
        return exchanged.access_token;
      },
    };
  }
  beforeAll(async () => {
    if (!baseUrl) throw new Error("missing-test-database");
    snapshots = await createMultiContextTestSnapshots(baseUrl, suffix, {
      channels: (pool) => bootstrapContextDatabase(channelsModule, pool),
      auth: (pool) => bootstrapContextDatabase(authModule, pool),
    });
    channelsUrl = snapshots.databaseUrls.channels;
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-07T12:00:00.000Z"));
    auth = authModule.createServices(pools.auth, {});
    oauth = createConnectorOAuthService(() => auth, { connectorRedirectUris: ["https://connector.example/callback"] });
    restart();
    await pools.auth.query(
      `INSERT INTO auth_identity_accounts (account_id,name,display_name,account_type,status,updated_at) VALUES ($1,'','Transport fixture','personal','active',now())`,
      [seller.accountId],
    );
    const sellerRole = "owner";
    await pools.auth.query(
      `INSERT INTO auth_identity_user_memberships (membership_id,user_id,account_id,role_key,role_permissions,status)
      VALUES ('membership_transport',$1,$2,$3,$4,'active')`,
      [seller.userId, seller.accountId, sellerRole, JSON.stringify(resolveRolePermissions(sellerRole))],
    );
    await connection();
    await healthy();
    ({ token, pairingId, refresh } = await pair());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const pool of singleConnectionPools.splice(0)) await (pool as unknown as { end(): Promise<void> }).end();
  });
  afterAll(async () => snapshots?.close());
  return {
    get db() {
      return pools.channels;
    },
    get authDb() {
      return pools.auth;
    },
    get services() {
      return services;
    },
    get token() {
      return token;
    },
    async refresh() {
      token = await refresh();
    },
    get pairingId() {
      return pairingId;
    },
    restart,
    singleConnectionServices,
    connection,
    pair,
    projectConnection,
    healthy,
    observation,
    async projectListing(listingId: string) {
      const store = createPostgresEventStore({ pool: pools.channels });
      const handlers = buildChannelListingStateProjectionHandlers(pools.channels);
      for (const event of await store.readStream({ streamId: `channels.channel-listing-channel_${listingId}` })) {
        const handler = handlers[event.eventType];
        if (handler) await handler(toTransportEvent(event));
      }
    },
    async request(
      operation: "claim" | "report" | "ingest",
      value: unknown = {},
      options: {
        token?: string;
        connectionId?: string;
        service?: ConnectorTransportRouteServices;
        db?: PgQueryable;
        headers?: Record<string, string>;
      } = {},
    ) {
      return createConnectorTransportRoutes(
        options.service ?? services.connectorFeed,
        options.db ?? pools.channels,
      ).request(`/connections/${options.connectionId ?? target.connectionId}/${operation}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token ?? token}`,
          "content-type": "application/json",
          ...(operation === "claim" ? { "X-Channel-Dispatch-Protocol": "1" } : {}),
          ...options.headers,
        },
        body: JSON.stringify(value),
      });
    },
    async membership(active: boolean) {
      await pools.auth.query(
        "UPDATE auth_identity_user_memberships SET status=$1 WHERE membership_id='membership_transport'",
        [active ? "active" : "revoked"],
      );
    },
    async revokeAuthGrant() {
      const grant = await oauth.resolveToken(token);
      if (!grant) throw new Error("missing-fixture-grant");
      await oauth.revoke(grant.grantId);
    },
    async pause() {
      await services.connections.pauseChannelConnection(target, transportContext);
      await projectConnection();
    },
    async effects() {
      const tables = [
        "channel_outbound_operations",
        "channel_outbound_lanes",
        "channel_provider_rate_state",
        "channel_outbound_reservation_settlements",
        "channel_sync_runs",
        "channel_sync_run_rows",
        "channel_connector_inbound_events",
        "channel_connector_inbound_payloads",
        "channels_channel_listing_links",
        "channels_channel_publication_operations",
        "channel_inventory_snapshots",
        "channel_inventory_snapshot_rows",
        "channel_export_schema_pins",
        "event_store_events",
      ];
      const e1 = Object.fromEntries(
        await Promise.all(
          tables.map(async (table) => [
            table,
            (await pools.channels.query(`SELECT row_to_json(t) AS row FROM ${table} t ORDER BY row_to_json(t)::text`))
              .rows,
          ]),
        ),
      );
      return {
        e1,
        e2: (await pools.channels.query("SELECT * FROM channel_connector_liveness_authority ORDER BY connection_id"))
          .rows,
        e3: (await pools.channels.query("SELECT * FROM channel_connector_audit ORDER BY request_id")).rows,
      };
    },
    async policy(value: ChannelHealthPolicy) {
      const store = createPostgresEventStore({ pool: pools.channels });
      const runtime = createPolicyRuntime({ eventStore: store, db: pools.channels });
      const existing = await pools.channels.query<{ document_id: string }>(
        "SELECT document_id FROM platform_policy_documents WHERE policy_key=$1",
        [channelHealthPolicy.policyKey],
      );
      const params = {
        status: "active" as const,
        value,
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: null,
        actorUserId: seller.userId,
      };
      const result = existing.rows[0]
        ? await runtime.revisePolicyDocument(
            channelHealthPolicy,
            existing.rows[0].document_id,
            params,
            transportContext,
          )
        : await runtime.createPolicyDocument(channelHealthPolicy, params, transportContext);
      const events = await store.readStream({
        streamId: `platform-policy.document-${result.documentId}`,
        fromVersion: result.version,
      });
      const handlers = services.projectors.find(
        (projector) => projector.projectionName === "platform-policy-document-projection",
      )?.handlers;
      if (!handlers) throw new Error("missing-owned-policy-projector");
      for (const event of events) {
        const handler = handlers[event.eventType];
        if (handler) await handler(toTransportEvent(event));
      }
    },
    /** Publishes the operator stop for exactly these connections; an empty list releases every one. */
    async operatorStop(connectionIds: readonly string[]) {
      const store = createPostgresEventStore({ pool: pools.channels });
      const runtime = createPolicyRuntime({ eventStore: store, db: pools.channels });
      const existing = await pools.channels.query<{ document_id: string }>(
        "SELECT document_id FROM platform_policy_documents WHERE policy_key=$1",
        [channelOutboundKillSwitchPolicy.policyKey],
      );
      const params = {
        status: "active" as const,
        value: { heldProviderKeys: [], heldConnectionIds: [...connectionIds].sort() },
        effectiveFrom: "2026-01-01T00:00:00Z",
        effectiveUntil: null,
        actorUserId: seller.userId,
      };
      const result = existing.rows[0]
        ? await runtime.revisePolicyDocument(
            channelOutboundKillSwitchPolicy,
            existing.rows[0].document_id,
            params,
            transportContext,
          )
        : await runtime.createPolicyDocument(channelOutboundKillSwitchPolicy, params, transportContext);
      const events = await store.readStream({
        streamId: `platform-policy.document-${result.documentId}`,
        fromVersion: result.version,
      });
      const handlers = services.projectors.find(
        (projector) => projector.projectionName === "platform-policy-document-projection",
      )?.handlers;
      if (!handlers) throw new Error("missing-owned-policy-projector");
      for (const event of events) {
        const handler = handlers[event.eventType];
        if (handler) await handler(toTransportEvent(event));
      }
    },
    async connectorPolicy(value: ConnectorPolicy) {
      const store = createPostgresEventStore({ pool: pools.channels });
      const runtime = createPolicyRuntime({ eventStore: store, db: pools.channels });
      const result = await runtime.createPolicyDocument(
        connectorTransportPolicy,
        {
          status: "active",
          value,
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveUntil: null,
          actorUserId: seller.userId,
        },
        transportContext,
      );
      const handlers = services.projectors.find(
        (projector) => projector.projectionName === "platform-policy-document-projection",
      )?.handlers;
      if (!handlers) throw new Error("missing-owned-policy-projector");
      for (const event of await store.readStream({ streamId: `platform-policy.document-${result.documentId}` })) {
        const handler = handlers[event.eventType];
        if (handler) await handler(toTransportEvent(event));
      }
      return result.documentId;
    },
    /** Quantities may go up: automatic sales are on, and the orders waiting to ship were read. */
    async allowRaises() {
      const at = new Date();
      await withPgTransaction(pools.channels, (tx) => setSaleAbsorption(tx, { ...target, enabled: true }, at));
      await pools.channels.query(
        `INSERT INTO channel_order_history_scans
           (connection_id,account_id,scan_id,status,listing,due_at,last_attempt,new_orders_read,new_orders_due_at)
         VALUES ($1,$2,$3,'complete',false,$4::timestamptz+interval '1 day',$4,true,$4::timestamptz+interval '1 day')
         ON CONFLICT (connection_id) DO UPDATE SET new_orders_read=true,new_orders_due_at=EXCLUDED.new_orders_due_at`,
        [target.connectionId, target.accountId, randomUUID(), at],
      );
    },
    /** Links an enqueued listing to its row in an export without a Condition column. */
    async linkTcgplayerRow(listingId: string, externalKey: string) {
      await pools.channels.query(
        "UPDATE channels_channel_listing_links SET external_listing_id=$2 WHERE channel_listing_id=$1",
        [`channel_${listingId}`, tcgplayerExternalListingId(externalKey, null)],
      );
    },
    /** A change for a listing that has a TCGplayer row, since no other is handed out, or for one without. */
    async enqueue(
      listingId: string,
      sequence?: number,
      operationKind: "publish" | "update" | "delist" = "publish",
      quantity?: number,
      row: "linked" | "no-row" = "linked",
    ): Promise<EnqueueOutboundOperation> {
      const channelListingId = `channel_${listingId}`;
      const store = createPostgresEventStore({ pool: pools.channels });
      const streamId = `channels.channel-listing-${channelListingId}`;
      const prior = await store.readStream({ streamId });
      const priorVersion = prior.at(-1)?.streamVersion ?? 0;
      sequence ??= priorVersion + 1;
      quantity ??= sequence;
      await pools.channels.query(
        `INSERT INTO channels_listing_publication_facts
        (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
         selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
        VALUES ($1,$2,$3,$4,'1.00','USD',1000000,'[]',$6,$5,now(),7)
        ON CONFLICT (listing_id) DO UPDATE SET listing_status=EXCLUDED.listing_status`,
        [
          listingId,
          target.accountId,
          `item_${listingId}`,
          `catalog_${listingId}`,
          operationKind === "delist" ? "withdrawn" : "active",
          deriveChannelSelectedOptionKey([]),
        ],
      );
      await pools.channels.query(
        `INSERT INTO channels_inventory_item_facts
        (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version)
        VALUES ($1,$2,$3,$4,now(),1)
        ON CONFLICT (item_id) DO UPDATE SET total_quantity=EXCLUDED.total_quantity`,
        [`item_${listingId}`, target.accountId, `catalog_${listingId}`, quantity],
      );
      await pools.channels.query(
        `INSERT INTO channels_external_catalog_item_reference_facts
        SELECT 'tcgplayer',$1,$2,'linked',now(),1
        WHERE NOT EXISTS (SELECT 1 FROM channels_external_catalog_item_reference_facts
          WHERE provider_key='tcgplayer' AND catalog_item_id=$2 AND link_state='linked')
        ON CONFLICT DO NOTHING`,
        [`product:${listingId}`, `catalog_${listingId}`],
      );
      await pools.channels.query(
        `INSERT INTO channels_connection_publication_settings
        (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
        VALUES ($1,'','','','null','[]',now(),1) ON CONFLICT DO NOTHING`,
        [target.connectionId],
      );
      const placeholder = "chase-sets:snapshot-preserved:tcgplayer";
      const common = {
        connectionId: target.connectionId,
        channelListingId,
        listingId,
        listingRevision: 7,
        desiredStateSequence: sequence,
        desiredStateHash: sequence.toString(16).padStart(64, "0"),
      };
      const data: ChannelListingDesiredStateChangedData =
        operationKind === "delist"
          ? {
              ...common,
              intent: "delist",
              delist: {
                channelListingId,
                listingRevision: 7,
                lastPublishedPrice: { amountMinor: 100, currency: "USD" },
                lastPublishedQuantity: 1,
                delistReasons: ["listing-not-active"],
              },
            }
          : {
              ...common,
              intent: operationKind,
              draft: {
                channelListingId,
                listingRevision: 7,
                title: placeholder,
                description: placeholder,
                categoryKey: placeholder,
                conditionKey: placeholder,
                price: { amountMinor: 100, currency: "USD" },
                quantity,
                attributes: [],
              },
            };
      const stored = await store.appendToStream({
        streamId,
        expectedVersion: priorVersion === 0 ? "no_stream" : priorVersion,
        context: transportContext,
        events: [channelListingEventCodec.encode({ type: "channels.channel-listing.desired-state-changed", data })],
      });
      const event = stored[0];
      if (!event) throw new Error("missing-fixture-desired-state-event");
      const transport = toTransportEvent(event);
      const projection = buildChannelListingStateProjectionHandlers(pools.channels)[event.eventType];
      const reaction = buildChannelOutboundOperationReactionHandlers(services.outboundSync)[event.eventType];
      if (!projection || !reaction) throw new Error("missing-owned-handler");
      await projection(transport);
      if (row === "linked")
        await pools.channels.query(
          `UPDATE channels_channel_listing_links SET external_listing_id=COALESCE(external_listing_id,$2)
           WHERE channel_listing_id=$1`,
          [channelListingId, tcgplayerExternalListingId(`product:${listingId}`, null)],
        );
      await reaction(transport);
      const input: EnqueueOutboundOperation = {
        ...common,
        operationKind,
        payload:
          data.intent === "delist" ? { kind: "delist", delist: data.delist } : { kind: "draft", draft: data.draft },
        envelope: {
          sourceEventId: String(event.eventId),
          sourceStreamId: streamId,
          sourceStreamVersion: event.streamVersion,
          sourceGlobalPosition: event.globalPosition,
          sourceOccurredAt: event.occurredAt,
        },
      };
      return input;
    },
  };
}
