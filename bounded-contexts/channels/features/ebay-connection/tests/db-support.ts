import { beforeAll, beforeEach, vi } from "vitest";
import { createPostgresEventStore, eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres";
import { credentialDatabase } from "../../credentials/tests/db-support";
import { createChannelsEventStore } from "../../connections/api/owner-epochs";
import { channelConnectionSchemaSql } from "../../connections/read-model/schema";
import { connectorFeedSchemaSql } from "../../connector-feed/read-model/schema";
import { outboundSyncSchemaSql } from "../../outbound-sync/read-model/schema";
import { createConnectorFeedRuntime } from "../../connector-feed/api/runtime";
import { createEbayConnectionRuntime } from "../api/runtime";
import type { EbayOAuthProvider } from "../api/provider";
import { parseEbayOAuthConfiguration } from "../domain/configuration";
import { testContext } from "../../connections/tests/test-support";
import { payload } from "../../credentials/tests/fixtures";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { encodeEnvelopeAad } from "../../credentials/domain/codecs";
import type { ChannelCredentialKeyring } from "../../credentials/domain/contracts";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { sealSecretEnvelope } from "@chase-sets/platform-runtime/secret-envelope";
import { module as channelsModule } from "../../../index";

export const owner = "acc_owner";
export const context = (accountId = owner) => ({
  ...testContext,
  audit: { ...testContext.audit, forAccountId: accountId as never },
});
export const config = parseEbayOAuthConfiguration("sandbox", "synthetic-app", "synthetic-secret", "synthetic-runame")!;
export const keys = (activeKeyId = "old"): ChannelCredentialKeyring => ({
  activeKeyId,
  keys: new Map([
    ["old", Buffer.alloc(32, 1)],
    ["new", Buffer.alloc(32, 2)],
    ["ebay-subject-root-v1", Buffer.alloc(32, 3)],
  ]),
});
export function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** Runs the passes of a listing check, and of the move it makes, until it ends. Returns how many there were. */
export async function finishListingCheck(
  db: ReturnType<ReturnType<typeof credentialDatabase>>,
  matches: { processListingCheck(): Promise<number> },
) {
  for (let passes = 0; passes < 50; passes++) {
    await db.query("UPDATE channels_ebay_listing_checks SET due_at=now() WHERE state='checking' AND lease_id IS NULL");
    if (!(await matches.processListingCheck())) return passes;
  }
  throw new Error("The listing check does not end.");
}
export function fixture(suffix: string) {
  const db = credentialDatabase(`ebay_${suffix}`);
  beforeAll(async () => {
    await bootstrapContextDatabase(channelsModule, db());
    await db().query(
      eventCorePostgresSchemaSql + channelConnectionSchemaSql + connectorFeedSchemaSql + outboundSyncSchemaSql,
    );
  });
  beforeEach(async () => {
    await db().query(`TRUNCATE channels_ebay_credential_refresh,channels_ebay_credential_refresh_outcomes,
    channel_connection_health,channel_health_observations,channel_connection_attention,
    channels_ebay_oauth_attempts,channels_ebay_disconnect_records,channels_ebay_seller_bindings,
    channels_connection_credentials,channels_ebay_account_deletion_receipts,channel_connections,channel_connector_pairings,
    channels_ebay_order_reads,channels_ebay_order_lines,channels_ebay_shipments,channels_ebay_sale_links,channel_order_attention,
    channels_ebay_new_listings,channels_ebay_label_runs,channels_ebay_listing_labels,channels_ebay_stock_runs,channels_ebay_listing_stock,channels_ebay_listing_photos,channels_ebay_card_origins,channels_ebay_listing_checks,channels_ebay_seller_setup,channels_ebay_closed_accounts,
    channel_outbound_operations,event_store_events,event_store_streams CASCADE`);
  });
  function runtime(overrides: Partial<Parameters<typeof createEbayConnectionRuntime>[0]> = {}) {
    const provider: EbayOAuthProvider = {
      exchange: vi.fn(async () => ({
        ...payload,
        issuedAt: new Date().toISOString(),
        accessExpiresAt: new Date(Date.now() + 7200000).toISOString(),
        refresh: { kind: "present" as const, token: "synthetic-refresh", expiresAt: "2030-01-01T00:00:00Z" },
      })),
      refresh: vi.fn(async (tokens) => ({
        ...tokens,
        issuedAt: new Date().toISOString(),
        accessExpiresAt: new Date(Date.now() + 7200000).toISOString(),
      })),
      identity: vi.fn(async () => "synthetic-subject"),
      revoke: vi.fn(async () => 200),
    };
    const eventStore = createChannelsEventStore({ pool: db() });
    const service = createEbayConnectionRuntime({
      db: db(),
      eventStore,
      configuration: config,
      keyring: keys(),
      provider,
      ...overrides,
    });
    const feed = createConnectorFeedRuntime({
      db: db(),
      eventStore,
      beforeConnectionLock: service.beforeConnectionLock,
      disconnectEffect: service.disconnectEffect,
    });
    /** Writes Connection history as it was stored, which `eventStore` would refuse. */
    const history = createPostgresEventStore({ pool: db() });
    return { service, provider: overrides.provider ?? provider, eventStore, history, feed };
  }
  async function authorize(r: ReturnType<typeof runtime>, accountId = owner, connectionId: string | null = null) {
    const { authorizationUrl } = await r.service.start(accountId, false, connectionId);
    return new URL(authorizationUrl).searchParams.get("state")!;
  }
  async function connect(r: ReturnType<typeof runtime>, accountId = owner) {
    return r.service.callback(accountId, await authorize(r, accountId), "synthetic-code", context(accountId));
  }
  const envelopes = async () =>
    (
      await db().query<{ row_id: string; token_generation: string; connection_id: string }>(
        "SELECT row_id,token_generation,connection_id FROM channels_connection_credentials ORDER BY row_id",
      )
    ).rows;
  /** Leaves an envelope that opens with its key, but whose contents are no tokens. */
  async function damage(connectionId: string) {
    const { row_id } = (await envelopes()).find(({ connection_id }) => connection_id === connectionId)!;
    const envelope = (await createChannelCredentialRuntime(keys()).readMetadata(db(), row_id))!;
    const sealed = sealSecretEnvelope(
      keys().keys.get(envelope.keyId)!,
      encodeEnvelopeAad(envelope),
      Buffer.from("synthetic-no-tokens"),
    );
    await db().query("UPDATE channels_connection_credentials SET iv=$2,ciphertext=$3,tag=$4 WHERE row_id=$1", [
      row_id,
      sealed.iv,
      sealed.ciphertext,
      sealed.tag,
    ]);
  }
  return { db, runtime, authorize, connect, envelopes, damage };
}
