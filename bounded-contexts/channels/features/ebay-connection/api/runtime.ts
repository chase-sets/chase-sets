import { randomUUID } from "node:crypto";
import { createId } from "@chase-sets/primitives/typed-ids";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { tryWithRowLease } from "@chase-sets/event-core-postgres/row-lease";
import { createEbaySubjectCipher } from "../../ebay-account-deletion/domain/subject";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { decodeTokenSet } from "../../credentials/domain/codecs";
import type {
  ChannelCredentialEnvelope,
  ChannelCredentialKeyring,
  ChannelOAuthTokenSet,
} from "../../credentials/domain/contracts";
import type { ChannelConnectionState, ChannelEnvironment } from "../../connections/domain/contracts";
import {
  decideChannelConnection,
  evolveChannelConnection,
  initialChannelConnectionState,
} from "../../connections/domain/domain";
import { channelConnectionEventCodec } from "../../connections/domain/codec";
import { assertOpaqueId } from "../../connections/domain/validation";
import {
  createChannelsEventStore,
  createConnectionEpochs,
  type ConnectionEpochs,
} from "../../connections/api/owner-epochs";
import { ebayHosts, type EbayOAuthConfiguration } from "../domain/configuration";
import {
  capabilitiesForConsent,
  createOAuthState,
  EbayConnectionError,
  hashOAuthState,
  scopesForCapabilities,
} from "../domain/oauth";
import { lockEbayConnectionBinding, type EbaySellerBinding } from "../read-model/binding";
import { ebayAccountClosed, lockEbayAccount } from "../read-model/closed-account";
import { createEbayOAuthProvider, revokeCurrentGrant, sendRevocation, type EbayOAuthProvider } from "./provider";
import {
  createEbayCredentialRefresh,
  type CurrentEbayCredential,
  type CurrentEbayEnvelope,
} from "./credential-refresh";
import { credentialRenewalStopped, retireCredentialRefresh } from "../read-model/refresh-schedule";
import { createConnectionHealthRuntime } from "../../connection-health/api/runtime";
import { resolveChannelHealthPolicy } from "../../connection-health/api/policy";
import { createConnectorLivenessReader } from "../../connector-feed/read-model/liveness";
import type { ConnectionHealthServices } from "../../connection-health/domain/contracts";
import { EbaySetupError } from "../domain/setup-material";
import { forgetEbayOrders } from "../../ebay-orders/read-model/store";
import { forgetNewListings } from "../../ebay-publication/read-model/new-listings";
import { ebayDeletionConsumerLeaseTable } from "../../ebay-account-deletion/read-model/consumer-schema";

type Target = Readonly<{ accountId: string; connectionId: string }>;
type Attempt = {
  account_id: string;
  candidate_connection_id: string;
  expected_connection_id: string | null;
  expected_generation: string | null;
  environment: ChannelEnvironment;
  ru_name: string;
  capabilities: string[];
  scopes: string[];
  created_at: Date;
};
// Longer than the whole bounded revocation, so a lease can only lapse once its calls are over.
const revocationLeaseTtlMs = 15_000;
const revocationLeaseKey = (bindingId: string) => `ebay-revocation:${bindingId}`;
type UnsentRevocation =
  | "no-usable-credential"
  | "already-revoking"
  | "seller-binding-changed"
  | "not-accepted"
  | "interrupted";
export function createEbayConnectionRuntime(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  configuration: EbayOAuthConfiguration | null;
  keyring: ChannelCredentialKeyring | null;
  provider?: EbayOAuthProvider;
  now?: () => Date;
  retireWork?: (db: PgQueryable, connectionId: string) => Promise<void>;
  connectionEpochs?: ConnectionEpochs;
  connectionHealth?: ConnectionHealthServices;
  classifyRefreshFailure?: (error: unknown) => "retryable" | "terminal";
}) {
  const config = deps.configuration;
  const provider = deps.provider ?? (config ? createEbayOAuthProvider(config) : null);
  const credentials = createChannelCredentialRuntime(deps.keyring);
  const cipher = createEbaySubjectCipher(deps.keyring);
  const now = deps.now ?? (() => new Date());
  const connectionEpochs = deps.connectionEpochs ?? createConnectionEpochs(deps.db);
  const configured = () => {
    if (!config || !provider) throw new EbayConnectionError("unavailable");
    return { config, provider };
  };
  // A grant is only ever sent to the environment that issued it. One left from the other
  // environment can still be disconnected here, without calling eBay.
  const issuedHere = (envelope: ChannelCredentialEnvelope) => !config || envelope.environment === config.environment;
  async function connection(db: PgQueryable, connectionId: string) {
    const streamId = `channels.connection-${connectionId}`;
    await db.query("SELECT stream_id FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [streamId]);
    const reader = createChannelsEventStore({
      pool: { query: db.query.bind(db), connect: deps.db.connect.bind(deps.db) },
    });
    const events = await readCompleteStream(reader, { streamId });
    return {
      state: events.reduce(
        (state, event) => evolveChannelConnection(state, channelConnectionEventCodec.decode(event)),
        initialChannelConnectionState,
      ),
      version: events.at(-1)?.streamVersion ?? 0,
    };
  }
  async function current(db: PgQueryable, target: Target) {
    const binding = await lockEbayConnectionBinding(db, target.connectionId);
    if (
      !binding ||
      binding.account_id !== target.accountId ||
      binding.current_connection_id !== target.connectionId ||
      !binding.credential_reference
    )
      throw new EbayConnectionError("stale-authorization");
    const envelope = await credentials.readMetadata(db, binding.credential_reference);
    if (
      !envelope ||
      envelope.accountId !== binding.account_id ||
      envelope.connectionId !== target.connectionId ||
      envelope.environment !== binding.environment ||
      envelope.providerKey !== "ebay"
    )
      throw new EbayConnectionError("stale-authorization");
    return { binding, envelope };
  }
  async function tokens(db: PgQueryable, envelope: ChannelCredentialEnvelope) {
    const capability = Object.freeze({});
    const resolver = createChannelCredentialRuntime(deps.keyring, [{ capability, binding: envelope }]);
    const bytes = await resolver.resolve(db, capability, { ...envelope, reference: envelope.rowId });
    try {
      return decodeTokenSet(bytes);
    } finally {
      bytes.fill(0);
    }
  }
  const withCurrentEnvelope: CurrentEbayEnvelope = async (target, expectedGeneration, work, transaction) => {
    const perform = async (db: PgQueryable) => {
      const { envelope } = await current(db, target);
      if (envelope.tokenGeneration !== expectedGeneration || !issuedHere(envelope))
        throw new EbayConnectionError("stale-authorization");
      return work(db, envelope);
    };
    return transaction ? perform(transaction) : withPgTransaction(deps.db, perform);
  };
  const withCurrentCredential: CurrentEbayCredential = (target, expectedGeneration, work, transaction) =>
    withCurrentEnvelope(
      target,
      expectedGeneration,
      async (db, envelope) => work(db, envelope, await tokens(db, envelope)),
      transaction,
    );
  const credentialRefresh = createEbayCredentialRefresh({
    db: deps.db,
    now,
    credentials,
    current: withCurrentCredential,
    currentEnvelope: withCurrentEnvelope,
    provider,
    environment: config?.environment ?? null,
    classifyFailure: deps.classifyRefreshFailure,
    health:
      deps.connectionHealth ??
      createConnectionHealthRuntime({
        db: deps.db,
        eventStore: deps.eventStore,
        connectorLiveness: createConnectorLivenessReader(deps.db),
        resolvePolicy: (db, at) => resolveChannelHealthPolicy(deps.eventStore, db, at),
        now: () => now().toISOString(),
      }),
  });
  /**
   * Revokes a grant whose disconnect is already committed. Never throws: the seller's connection is gone and
   * recorded as unconfirmed whatever happens here. The binding is read after the lease is held, so either this
   * sees a newer authorization and sends nothing, or that authorization sees the lease and is refused. eBay may
   * end every grant of the seller, so consent given before its answer is refused too: the disconnect time moves
   * to that answer before the lease is released.
   */
  async function revokeDisconnectedGrant(connectionId: string, bindingId: string, refreshToken: string | null) {
    // Neither the token nor an error's message may be logged.
    const warn = (reason: UnsentRevocation, detail: Readonly<{ status?: number | null; error?: string }> = {}) =>
      console.warn("[channels] an eBay revocation was skipped or failed", { connectionId, reason, ...detail });
    if (!provider || !refreshToken) return warn("no-usable-credential");
    try {
      const attempt = await tryWithRowLease(
        deps.db,
        { table: ebayDeletionConsumerLeaseTable, key: revocationLeaseKey(bindingId), ttlMs: revocationLeaseTtlMs },
        async (lease) => {
          const binding = await deps.db.query<{ current_connection_id: string | null }>(
            "SELECT current_connection_id FROM channels_ebay_seller_bindings WHERE binding_id=$1 FOR SHARE",
            [bindingId],
          );
          if (binding.rows[0]?.current_connection_id !== null) return warn("seller-binding-changed");
          await lease.confirm();
          const status = await sendRevocation(provider, refreshToken);
          if (status === null || status < 200 || status > 299) warn("not-accepted", { status });
          await deps.db.query(
            "UPDATE channels_ebay_disconnect_records SET disconnected_at=GREATEST(disconnected_at,$2) WHERE connection_id=$1",
            [connectionId, now()],
          );
        },
      );
      if (!attempt.acquired) warn("already-revoking");
    } catch (error) {
      warn("interrupted", { error: error instanceof Error ? error.name : "unknown" });
    }
  }
  /** Refuses consent that a disconnect or its revocation may have overtaken. The caller holds the binding's row. */
  async function assertConsentFollowsDisconnect(db: PgQueryable, bindingId: string, consentedAt: Date) {
    // The lease first: its holder moves the disconnect time before releasing it, so no revocation falls between.
    const revoking = await db.query(
      `SELECT 1 FROM ${ebayDeletionConsumerLeaseTable} WHERE lease_key=$1 AND expires_at>clock_timestamp()`,
      [revocationLeaseKey(bindingId)],
    );
    if (revoking.rows.length) throw new EbayConnectionError("stale-authorization");
    const disconnected = await db.query(
      `SELECT 1 FROM channels_ebay_disconnect_records WHERE binding_id=$1 AND disconnected_at >= $2 LIMIT 1`,
      [bindingId, consentedAt],
    );
    if (disconnected.rows.length) throw new EbayConnectionError("stale-authorization");
  }
  async function withSellerSetupCredential<T>(
    target: Target,
    work: (
      db: PgQueryable,
      envelope: ChannelCredentialEnvelope,
      material: ChannelOAuthTokenSet,
      capabilities: readonly string[],
    ) => Promise<T>,
    transaction?: PgQueryable,
  ): Promise<T> {
    configured();
    const execute = async (db: PgQueryable) => {
      const { binding, envelope } = await current(db, target);
      if (!issuedHere(envelope) || !binding.capabilities.includes("sellerSetup"))
        throw new EbaySetupError("credential-not-current");
      const material = await tokens(db, envelope);
      if (!material.accessExpiresAt || Date.parse(material.accessExpiresAt) <= now().getTime())
        throw new EbaySetupError("credential-not-current");
      return work(db, envelope, material, binding.capabilities);
    };
    return transaction ? execute(transaction) : withPgTransaction(deps.db, execute);
  }
  return {
    credentialRefresh,
    enabled: config !== null,
    environment: config?.environment ?? null,
    withSellerSetupCredential,
    credentialAuthority: {
      async resolve(reference: string) {
        try {
          const envelope = await credentials.readMetadata(deps.db, reference);
          if (!envelope || envelope.providerKey !== "ebay") return null;
          return await withSellerSetupCredential(envelope, async (_db, current) =>
            current.rowId === reference
              ? {
                  accountId: current.accountId,
                  providerKey: "ebay",
                  environment: current.environment,
                  generation: current.tokenGeneration,
                  status: "current" as const,
                }
              : null,
          );
        } catch {
          return null;
        }
      },
    },
    consent: (publication: boolean) => ({
      environment: config?.environment ?? null,
      scopes: scopesForCapabilities(publication),
      capabilities: capabilitiesForConsent(publication),
    }),
    async start(accountId: string, publication: boolean, connectionId: string | null = null) {
      const { config } = configured();
      assertOpaqueId(accountId, "accountId");
      if (typeof publication !== "boolean") throw new EbayConnectionError("invalid-request");
      const state = createOAuthState();
      await withPgTransaction(deps.db, async (db) => {
        await db.query("LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE");
        await lockEbayAccount(db, accountId);
        if (await ebayAccountClosed(db, accountId)) throw new EbayConnectionError("stale-authorization");
        const at = now();
        const expected = connectionId ? await current(db, { accountId, connectionId }) : null;
        await db.query(
          `INSERT INTO channels_ebay_oauth_attempts
          (state_hash,account_id,candidate_connection_id,expected_connection_id,expected_generation,environment,ru_name,capabilities,scopes,created_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            hashOAuthState(state),
            accountId,
            createId("chn"),
            connectionId,
            expected?.envelope.tokenGeneration ?? null,
            config.environment,
            config.ruName,
            JSON.stringify(capabilitiesForConsent(publication)),
            JSON.stringify(scopesForCapabilities(publication)),
            at,
            new Date(at.getTime() + 600000),
          ],
        );
      });
      const url = new URL(`${ebayHosts(config.environment).consent}/oauth2/authorize`);
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.ruName,
        response_type: "code",
        scope: scopesForCapabilities(publication).join(" "),
        state,
      }).toString();
      return { authorizationUrl: url.toString() };
    },
    async consume(accountId: string, state: string) {
      const { config } = configured();
      const result = await deps.db.query<Attempt>(
        `UPDATE channels_ebay_oauth_attempts SET consumed_at=$1
        WHERE state_hash=$2 AND account_id=$3 AND environment=$4 AND ru_name=$5 AND consumed_at IS NULL AND expires_at>$1
        RETURNING *`,
        [now(), hashOAuthState(state), accountId, config.environment, config.ruName],
      );
      if (result.rows.length !== 1) throw new EbayConnectionError("invalid-state");
      return result.rows[0]!;
    },
    async callback(accountId: string, state: string, code: string, context: EventStoreContext) {
      const { provider, config } = configured();
      if (typeof code !== "string" || !code.length || code.length > 8192)
        throw new EbayConnectionError("invalid-request");
      const attempt = await this.consume(accountId, state);
      const signal = AbortSignal.timeout(20000);
      const candidate = await provider.exchange(code, signal);
      const subject = await provider.identity(candidate.accessToken, signal);
      const fingerprint = cipher.fingerprint(subject);
      const creationKey = `connection/${attempt.candidate_connection_id}`;
      return connectionEpochs.transaction([creationKey], async (db: PgQueryable) => {
        // Local admission order: attempts table, Chase Sets account, exact attempt, seller binding.
        // Completion takes the exclusive table lock and removes even consumed attempts. Chase Sets account closure
        // removes the account's attempts, but a process of an older release can still add one afterwards.
        await db.query("LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE");
        await lockEbayAccount(db, accountId);
        if (await ebayAccountClosed(db, accountId)) throw new EbayConnectionError("stale-authorization");
        const valid = await db.query(
          `SELECT 1 FROM channels_ebay_oauth_attempts
          WHERE state_hash=$1 AND account_id=$2 AND candidate_connection_id=$3
          AND consumed_at IS NOT NULL AND expires_at>$4 FOR UPDATE`,
          [hashOAuthState(state), accountId, attempt.candidate_connection_id, now()],
        );
        if (!valid.rows.length) throw new EbayConnectionError("stale-authorization");
        const bindingId = randomUUID();
        const sealed = cipher.seal(bindingId, subject);
        await db.query(
          `INSERT INTO channels_ebay_seller_bindings
          (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,ciphertext,tag,capabilities)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'[]') ON CONFLICT (environment,subject_fingerprint) DO NOTHING`,
          [
            bindingId,
            accountId,
            config.environment,
            fingerprint,
            sealed.keyId,
            sealed.iv,
            sealed.ciphertext,
            sealed.tag,
          ],
        );
        const binding = (
          await db.query<EbaySellerBinding>(
            `SELECT * FROM channels_ebay_seller_bindings WHERE environment=$1 AND subject_fingerprint=$2 FOR UPDATE`,
            [config.environment, fingerprint],
          )
        ).rows[0]!;
        if (binding.account_id !== accountId) throw new EbayConnectionError("seller-conflict");
        if (!binding.subject_fingerprint || !binding.subject_key_id) throw new EbayConnectionError("unavailable");
        cipher.assertAvailable({ fingerprint: binding.subject_fingerprint, keyId: binding.subject_key_id });
        if (attempt.expected_connection_id && attempt.expected_connection_id !== binding.current_connection_id)
          throw new EbayConnectionError("stale-authorization");
        await assertConsentFollowsDisconnect(db, binding.binding_id, attempt.created_at);
        let connectionId = binding.current_connection_id;
        let envelope: ChannelCredentialEnvelope;
        if (connectionId) {
          const live = await current(db, { accountId, connectionId });
          if (
            attempt.expected_generation !== null &&
            Number(attempt.expected_generation) !== live.envelope.tokenGeneration
          )
            throw new EbayConnectionError("stale-authorization");
          const loaded = await connection(db, connectionId);
          if (loaded.state.status === "disconnected" || loaded.state.accountId !== accountId)
            throw new EbayConnectionError("stale-authorization");
          envelope = await credentials.supersede(db, live.envelope, candidate, now().toISOString());
          await deps.retireWork?.(db, connectionId);
        } else {
          connectionId = attempt.candidate_connection_id;
          await db.query(
            "UPDATE channels_ebay_seller_bindings SET current_connection_id=$2,credential_reference='pending' WHERE binding_id=$1",
            [binding.binding_id, connectionId],
          );
          envelope = await credentials.create(
            db,
            { accountId, connectionId, providerKey: "ebay", environment: config.environment },
            candidate,
            now().toISOString(),
          );
          const events = decideChannelConnection(initialChannelConnectionState, {
            type: "ConnectChannel",
            accountId,
            connectionId,
            providerKey: "ebay",
            environment: config.environment,
            createdAt: now().toISOString(),
          });
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId: `channels.connection-${connectionId}`,
            expectedVersion: "no_stream",
            events: events.map(channelConnectionEventCodec.encode),
            context,
            wakeSourceContextName: "channels",
          });
        }
        await db.query(
          "UPDATE channels_ebay_seller_bindings SET credential_reference=$2,capabilities=$3 WHERE binding_id=$1",
          [binding.binding_id, envelope.rowId, JSON.stringify(attempt.capabilities)],
        );
        await credentialRefresh.initialize(db, envelope, candidate, context);
        return { connectionId };
      });
    },
    async beforeConnectionLock(db: PgQueryable, input: Target) {
      await lockEbayConnectionBinding(db, input.connectionId);
    },
    async prepareAccountDeletionDisconnect(target: Target) {
      const refreshToken = await withPgTransaction(deps.db, async (db) => {
        try {
          const { envelope } = await current(db, target);
          const material = await tokens(db, envelope);
          return issuedHere(envelope) &&
            material.refresh.kind === "present" &&
            (!material.refresh.expiresAt || Date.parse(material.refresh.expiresAt) > now().getTime())
            ? material.refresh.token
            : null;
        } catch {
          return null;
        }
      });
      return revokeCurrentGrant(provider, refreshToken);
    },
    /**
     * Removes local custody and records the disconnect in the caller's transaction. It never calls eBay: it returns
     * the revocation for the caller to run once that transaction has committed. The record is always "unconfirmed",
     * because no eBay answer proves revocation, so a crash before or during the call leaves the right record.
     */
    async disconnectEffect(
      db: PgQueryable,
      state: ChannelConnectionState,
      remoteRevocation?: "unconfirmed",
    ): Promise<(() => Promise<void>) | undefined> {
      if (state.providerKey !== "ebay") return undefined;
      const target = { accountId: state.accountId!, connectionId: state.connectionId! };
      const { binding, envelope } = await current(db, target);
      let refreshToken: string | null = null;
      if (!remoteRevocation) {
        try {
          const material = await tokens(db, envelope);
          if (
            issuedHere(envelope) &&
            material.refresh.kind === "present" &&
            (!material.refresh.expiresAt || Date.parse(material.refresh.expiresAt) > now().getTime())
          )
            refreshToken = material.refresh.token;
        } catch {
          /* Unusable custody still requires local removal. */
        }
      }
      await credentials.delete(db, envelope);
      await retireCredentialRefresh(db, target.connectionId);
      await forgetEbayOrders(db, target.connectionId);
      await forgetNewListings(db, target.connectionId);
      await db.query(
        `UPDATE channel_outbound_operations SET status='failed',revision=revision+1,terminal_reason='connection-disconnected',terminal_at=$2
        WHERE connection_id=$1 AND status IN ('pending','in-flight')`,
        [target.connectionId, now()],
      );
      await deps.retireWork?.(db, target.connectionId);
      await db.query(
        `INSERT INTO channels_ebay_disconnect_records (connection_id,binding_id,account_id,remote_revocation,seller_instruction,disconnected_at)
        VALUES ($1,$2,$3,'unconfirmed','remove-chase-sets-access',$4)`,
        [target.connectionId, binding.binding_id, target.accountId, now()],
      );
      await db.query(
        "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL,capabilities='[]' WHERE binding_id=$1",
        [binding.binding_id],
      );
      if (remoteRevocation) return undefined;
      return () => revokeDisconnectedGrant(target.connectionId, binding.binding_id, refreshToken);
    },
    async detail(target: Target) {
      return withPgTransaction(deps.db, async (db) => {
        const binding = await lockEbayConnectionBinding(db, target.connectionId);
        if (!binding || binding.account_id !== target.accountId) return null;
        const result = await db.query<{ capabilities: string[]; remoteRevocation: string | null }>(
          `SELECT capabilities,NULL::text AS "remoteRevocation" FROM channels_ebay_seller_bindings WHERE current_connection_id=$1 AND account_id=$2
        UNION ALL SELECT '[]'::jsonb,remote_revocation FROM channels_ebay_disconnect_records WHERE connection_id=$1 AND account_id=$2`,
          [target.connectionId, target.accountId],
        );
        const loaded = await connection(db, target.connectionId);
        if (!result.rows[0] || loaded.state.accountId !== target.accountId) return null;
        return {
          ...result.rows[0],
          environment: binding.environment,
          status: loaded.state.status,
          renewalNeeded: await credentialRenewalStopped(db, target.connectionId),
        };
      });
    },
    withCurrentCredential,
  };
}
export type EbayConnectionServices = ReturnType<typeof createEbayConnectionRuntime>;
