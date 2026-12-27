import { randomBytes, randomUUID } from "node:crypto";
import { retryAfterConnectorRecovery } from "../../outbound-sync/api/staged-holds";
import { changeConnectorLivenessPairing } from "../read-model/liveness";
import {
  publishSellerMarketEvidenceWithdrawals,
  resolveSellerMarketEvidenceSubject,
  withdrawSellerMarketEvidence,
} from "../read-model/seller-market-evidence";
import { sellerMarketEvidenceEventContext } from "../domain/seller-market-evidence";
import { tcgplayerSellerAccountClosed } from "../../tcgplayer-orders/read-model/seller-binding";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import {
  connectorRecord,
  connectorSecretDigest,
  connectorString,
  type ConnectorOAuthService,
  type ConnectorPairingRevocation,
} from "../../../support/request-support/connector-oauth";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { channelConnectionEventCodec } from "../../connections/domain/codec";
import { createConnectionEpochs, type ConnectionEpochs } from "../../connections/api/owner-epochs";
import { armReadyToShipCanary } from "../../outbound-sync/api/ready-to-ship-canary";
import { assertCanaryHandoff } from "../../outbound-sync/domain/ready-to-ship-canary";
import { loadOwned } from "../../connections/api/runtime";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import {
  decideChannelConnection,
  evolveChannelConnection,
  initialChannelConnectionState,
} from "../../connections/domain/domain";
import {
  ChannelConnectionError,
  type ChannelConnectionServices,
  type ChannelConnectionState,
} from "../../connections/domain/contracts";
import {
  ConnectorPairingError,
  connectorOperations,
  type ConnectorAuthority,
  type ConnectorIdentity,
  type ConnectorOperation,
  connectorGrantorActive,
  type ConnectorPairingDetail,
} from "../domain/contracts";

type PairingRow = {
  pairing_id: string;
  connection_id: string;
  account_id: string;
  user_id: string;
  state: "code" | "paired" | "closed";
  revision: number;
  code_hash: string | null;
  code_expires_at: Date | string;
  grant_id: string | null;
};
type ConnectionQuery = Readonly<{ accountId: string; connectionId: string }>;
type Seller = Readonly<{ userId: string; accountId: string; permissions: readonly string[] }>;
type Identify = (identity: ConnectorIdentity) => void;
const ignoreIdentity: Identify = () => {};

export function createConnectorFeedRuntime(
  deps: Readonly<{
    db: PgTransactionalPool;
    eventStore: PostgresEventStore;
    oauth?: ConnectorOAuthService;
    /** Enough to end a pairing, for a host that never serves an extension. */
    pairingRevocation?: ConnectorPairingRevocation;
    readyToShipCanaryOwnerUserId?: string;
    now?: () => Date;
    connectionEpochs?: ConnectionEpochs;
    beforeConnectionLock?: (db: PgQueryable, input: ConnectionQuery) => Promise<void>;
    disconnectEffect?: EbayConnectionServices["disconnectEffect"];
  }>,
) {
  const now = deps.now ?? (() => new Date());
  const connectionEpochs = deps.connectionEpochs ?? createConnectionEpochs(deps.db);
  function oauth(): ConnectorOAuthService {
    if (!deps.oauth) throw new ConnectorPairingError("unavailable");
    return deps.oauth;
  }
  function query(input: ConnectionQuery): ConnectionQuery {
    const value = connectorRecord(input, ["accountId", "connectionId"]);
    return { accountId: connectorString(value.accountId), connectionId: connectorString(value.connectionId) };
  }
  async function transact<T>(
    input: ConnectionQuery,
    work: (db: PgQueryable, state: ChannelConnectionState, version: number) => Promise<T>,
    changingConnection = false,
    transaction?: PgQueryable,
  ): Promise<T> {
    const checked = query(input);
    const perform = async (db: PgQueryable) => {
      await deps.beforeConnectionLock?.(db, checked);
      const streamId = `channels.connection-${checked.connectionId}`;
      await db.query("SELECT stream_id FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
      const reader = createPostgresEventStore({
        pool: { query: db.query.bind(db), connect: deps.db.connect.bind(deps.db) },
      });
      const events = await readCompleteStream(reader, { streamId });
      const state = events.reduce(
        (current, event) => evolveChannelConnection(current, channelConnectionEventCodec.decode(event)),
        initialChannelConnectionState,
      );
      if (state.connectionId !== checked.connectionId || state.accountId !== checked.accountId)
        throw new ConnectorPairingError("connection-not-found");
      await db.query("SELECT connection_id FROM channel_connections WHERE connection_id=$1 FOR SHARE", [
        checked.connectionId,
      ]);
      return work(db, state, events.at(-1)?.streamVersion ?? 0);
    };
    // The installed disconnect closes before pairing/token or stream effects.
    if (transaction) return perform(transaction);
    return changingConnection
      ? connectionEpochs.transaction([`connection/${checked.connectionId}`], perform)
      : withPgTransaction(deps.db, perform);
  }
  async function latest(db: PgQueryable, connectionId: string): Promise<PairingRow | null> {
    const rows = await db.query<PairingRow>(
      `SELECT * FROM channel_connector_pairings WHERE connection_id = $1
      ORDER BY created_sequence DESC LIMIT 1 FOR UPDATE`,
      [connectionId],
    );
    return rows.rows[0] ?? null;
  }
  async function close(db: PgQueryable, pairing: PairingRow): Promise<void> {
    if (pairing.state === "closed") return;
    await changeConnectorLivenessPairing(db, pairing.connection_id, null);
    // Auth commits first. A Channels rollback may retain a revoked pairing, never a usable replacement.
    await (deps.pairingRevocation ?? oauth()).revokePairing({
      connectionId: pairing.connection_id,
      accountId: pairing.account_id,
      pairingId: pairing.pairing_id,
      userId: pairing.user_id,
    });
    const result = await db.query(
      `UPDATE channel_connector_pairings SET state = 'closed', closed_at = $1,
      code_hash = NULL, revision = revision + 1 WHERE pairing_id = $2 AND revision = $3 AND state = $4 RETURNING pairing_id`,
      [now().toISOString(), pairing.pairing_id, pairing.revision, pairing.state],
    );
    if (result.rows.length !== 1) throw new ConnectorPairingError("conflict");
    await publishPairing(db, pairing, "closed", pairing.revision + 1, pairing.grant_id);
  }
  async function publishPairing(
    db: PgQueryable,
    pairing: Pick<PairingRow, "pairing_id" | "connection_id" | "account_id" | "user_id">,
    state: PairingRow["state"],
    revision: number,
    grantId: string | null,
  ) {
    const reader = createPostgresEventStore({
      pool: { query: db.query.bind(db), connect: deps.db.connect.bind(deps.db) },
    });
    const connectionEvents = await readCompleteStream(reader, {
      streamId: `channels.connection-${pairing.connection_id}`,
    });
    const opening = connectionEvents[0];
    if (!opening) throw new ConnectorPairingError("connection-not-found");
    await deps.eventStore.appendToStreamInTransaction(db, {
      streamId: `channels.connector-pairing-${pairing.pairing_id}`,
      expectedVersion: revision === 1 ? "no_stream" : revision - 1,
      wakeSourceContextName: "channels",
      context: {
        tenantId: opening.tenantId,
        audit: { performedByUserId: parseTypedId(pairing.user_id, "usr"), forAccountId: opening.forAccountId },
      },
      events: [
        {
          eventType: `channels.connector-pairing.${state === "code" ? "code-created" : state === "paired" ? "paired" : "closed"}`,
          payload: {
            pairingId: pairing.pairing_id,
            connectionId: pairing.connection_id,
            accountId: pairing.account_id,
            userId: pairing.user_id,
            state,
            revision,
            grantId,
            occurredAt: now().toISOString(),
          },
        },
      ],
    });
  }
  async function sellerAllowed(seller: Seller, input: Pick<ConnectionQuery, "accountId">): Promise<void> {
    if (
      seller.accountId !== input.accountId ||
      !seller.permissions.includes("channels.manage") ||
      !(await oauth().hasMembership(seller.userId, input.accountId))
    )
      throw new ConnectorPairingError("authorization-refused");
  }
  async function readAuthorityLocked(
    db: PgQueryable,
    input: ConnectionQuery,
    state: ChannelConnectionState,
  ): Promise<ConnectorAuthority> {
    let pairing = await latest(db, input.connectionId);
    const grant = pairing?.grant_id ? await oauth().readGrant(pairing.grant_id) : null;
    const bound =
      !!pairing &&
      !!grant &&
      grant.connectionId === input.connectionId &&
      grant.accountId === input.accountId &&
      grant.pairingId === pairing.pairing_id &&
      grant.grantId === pairing.grant_id &&
      grant.userId === pairing.user_id;
    const connected = state.status === "active" || state.status === "paused";
    if (
      pairing &&
      pairing.state !== "closed" &&
      (!connected ||
        (pairing.state === "code" && new Date(pairing.code_expires_at).getTime() <= now().getTime()) ||
        (pairing.state === "paired" && (!bound || !grant?.valid)))
    ) {
      await close(db, pairing);
      pairing = { ...pairing, state: "closed" };
    }
    const live = connected && pairing?.state === "paired" && bound && grant?.valid === true;
    const membership = live && grant ? await oauth().hasMembership(grant.userId, grant.accountId) : false;
    if (!state.status) throw new ConnectorPairingError("connection-not-found");
    return {
      connectionId: input.connectionId,
      accountId: input.accountId,
      connectionState: state.status,
      inbound: live ? "live" : pairing?.state === "closed" ? "revoked" : "absent",
      pairingId: pairing?.pairing_id ?? null,
      grant: bound ? grant : null,
      claimReportAllowed: membership,
    };
  }
  async function readAuthority(input: ConnectionQuery): Promise<ConnectorAuthority> {
    return transact(input, (db, state) => readAuthorityLocked(db, input, state));
  }
  async function detail(input: ConnectionQuery, identify: Identify = ignoreIdentity): Promise<ConnectorPairingDetail> {
    return transact(input, async (db, state) => {
      identify({ connectionId: input.connectionId, pairingId: null });
      const before = await latest(db, input.connectionId);
      const authority = await readAuthorityLocked(db, input, state);
      const pairing = await latest(db, input.connectionId);
      identify({ connectionId: input.connectionId, pairingId: pairing?.pairing_id ?? null });
      const expired = before?.state === "code" && new Date(before.code_expires_at).getTime() <= now().getTime();
      const liveness = await db.query<{ last_seen_at: Date | null }>(
        "SELECT last_seen_at FROM channel_connector_liveness_authority WHERE connection_id=$1",
        [input.connectionId],
      );
      const shown = expired ? "expired" : !pairing || pairing.state === "closed" ? "unpaired" : pairing.state;
      return {
        state: shown,
        pairingId: pairing?.pairing_id ?? null,
        revision: pairing?.revision ?? null,
        codeExpiresAt: pairing ? new Date(pairing.code_expires_at).toISOString() : null,
        lastSeenAt: liveness.rows[0]?.last_seen_at?.toISOString() ?? null,
        // A pairing whose grantor left still takes inbound facts but is refused claims and reports.
        grantorActive: shown === "paired" ? connectorGrantorActive(authority) : null,
      };
    });
  }
  /**
   * Open a ten-minute pairing request, closing any earlier pairing of the connection. With
   * `keepPaired`, a connection whose extension is live-paired by a current member is refused with
   * `conflict` under the same connection lock instead, so a page drawn before the extension paired
   * cannot undo it. A live pairing whose grantor has left the account is refused claims and
   * reports, so `keepPaired` lets a current member replace it.
   */
  async function createPairingCode(
    input: ConnectionQuery,
    seller: Seller,
    identify: Identify = ignoreIdentity,
    options: Readonly<{ keepPaired?: boolean }> = {},
  ) {
    await sellerAllowed(seller, input);
    return transact(input, async (db, state) => {
      identify({ connectionId: input.connectionId, pairingId: null });
      // Closure ends every pairing it finds. This refuses one asked for while the account's connection still ends.
      if (
        (state.status !== "active" && state.status !== "paused") ||
        (await tcgplayerSellerAccountClosed(db, input.accountId))
      )
        throw new ConnectorPairingError("authorization-refused");
      if (options.keepPaired && connectorGrantorActive(await readAuthorityLocked(db, input, state)) === true)
        throw new ConnectorPairingError("conflict");
      const previous = await latest(db, input.connectionId);
      if (previous) await close(db, previous);
      const pairingId = `pair_${randomUUID()}`;
      await changeConnectorLivenessPairing(db, input.connectionId, pairingId);
      const code = randomBytes(32).toString("base64url");
      const at = now();
      const expiresAt = new Date(at.getTime() + 600_000).toISOString();
      await db.query(
        `INSERT INTO channel_connector_pairings
        (pairing_id, connection_id, account_id, user_id, state, revision, code_hash, code_expires_at, created_at)
        VALUES ($1,$2,$3,$4,'code',1,$5,$6,$7)`,
        [
          pairingId,
          input.connectionId,
          input.accountId,
          seller.userId,
          connectorSecretDigest(code),
          expiresAt,
          at.toISOString(),
        ],
      );
      await publishPairing(
        db,
        {
          pairing_id: pairingId,
          connection_id: input.connectionId,
          account_id: input.accountId,
          user_id: seller.userId,
        },
        "code",
        1,
        null,
      );
      identify({ connectionId: input.connectionId, pairingId });
      return { pairingId, revision: 1, code, expiresAt };
    });
  }
  async function authorizePairing(input: unknown, seller: Seller, identify: Identify = ignoreIdentity) {
    const body = await oauth().validateAuthorization(input);
    await sellerAllowed(seller, { accountId: seller.accountId });
    async function candidates(expired: boolean) {
      return deps.db.query<PairingRow>(
        `SELECT p.* FROM channel_connector_pairings p
         WHERE p.account_id = $1 AND p.user_id = $2 AND p.state = 'code'
           AND (SELECT event_type FROM event_store_events
             WHERE stream_id = 'channels.connection-' || p.connection_id
             ORDER BY stream_version DESC LIMIT 1)
             IN ('channels.connection.activated', 'channels.connection.paused', 'channels.connection.resumed')
           AND (p.code_expires_at <= $3) = $4
           AND NOT EXISTS (SELECT 1 FROM channel_connector_pairings newer
             WHERE newer.connection_id = p.connection_id AND newer.created_sequence > p.created_sequence)
         ORDER BY p.created_sequence DESC LIMIT 2`,
        [seller.accountId, seller.userId, now().toISOString(), expired],
      );
    }
    const result = await candidates(false);
    if (result.rows.length > 1) throw new ConnectorPairingError("conflict", "pairing_code_ambiguous");
    const found = result.rows[0] ?? (await candidates(true)).rows[0];
    if (!found) throw new ConnectorPairingError("invalid-credential");
    const target = { accountId: found.account_id, connectionId: found.connection_id };
    return transact(target, async (db, state) => {
      await sellerAllowed(seller, target);
      const pairing = await latest(db, target.connectionId);
      if (
        !pairing ||
        pairing.pairing_id !== found.pairing_id ||
        pairing.state !== "code" ||
        pairing.revision !== found.revision ||
        pairing.user_id !== seller.userId ||
        pairing.account_id !== seller.accountId
      )
        throw new ConnectorPairingError("conflict");
      identify({ connectionId: target.connectionId, pairingId: pairing.pairing_id });
      if (new Date(pairing.code_expires_at).getTime() <= now().getTime())
        throw new ConnectorPairingError("pairing-expired");
      if (state.status !== "active" && state.status !== "paused")
        throw new ConnectorPairingError("authorization-refused");
      await changeConnectorLivenessPairing(db, target.connectionId, pairing.pairing_id);
      const authorized = await oauth().authorize(
        {
          client_id: body.client_id,
          redirect_uri: body.redirect_uri,
          code_challenge: body.code_challenge,
          code_challenge_method: body.code_challenge_method,
        },
        { ...target, pairingId: pairing.pairing_id, userId: seller.userId },
      );
      const updated = await db.query(
        `UPDATE channel_connector_pairings SET state = 'paired', code_hash = NULL,
        grant_id = $1, revision = revision + 1 WHERE pairing_id = $2 AND revision = $3 AND state = 'code' RETURNING pairing_id`,
        [authorized.grantId, pairing.pairing_id, pairing.revision],
      );
      if (updated.rows.length !== 1) throw new ConnectorPairingError("conflict");
      await publishPairing(db, pairing, "paired", pairing.revision + 1, authorized.grantId);
      return { code: authorized.code };
    });
  }
  async function unpair(
    input: ConnectionQuery,
    pairingId: string,
    revision: number,
    seller: Seller,
    identify: Identify = ignoreIdentity,
  ) {
    connectorString(pairingId);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ConnectorPairingError("invalid-request");
    await sellerAllowed(seller, input);
    await transact(input, async (db) => {
      identify({ connectionId: input.connectionId, pairingId: null });
      const pairing = await latest(db, input.connectionId);
      if (!pairing || pairing.pairing_id !== pairingId) throw new ConnectorPairingError("conflict");
      identify({ connectionId: input.connectionId, pairingId });
      if (pairing.state === "closed") return;
      if (pairing.revision !== revision) throw new ConnectorPairingError("conflict");
      await close(db, pairing);
    });
  }
  // The disconnect transaction only queues the pseudonym. Its withdrawal event is appended
  // later, with others, so the permanent event is not written alongside the connection's.
  async function withdrawEvidence(db: PgQueryable, scope: ConnectionQuery) {
    await withdrawSellerMarketEvidence(db, scope);
  }
  /** One worker pass: publishes a batch of queued withdrawals in its own transaction. */
  async function publishEvidenceWithdrawals(limit = 100): Promise<number> {
    return withPgTransaction(deps.db, (db) =>
      publishSellerMarketEvidenceWithdrawals(db, limit, now(), async (payload) => {
        await deps.eventStore.appendToStreamInTransaction(db, {
          streamId: `channels.seller-market-evidence-withdrawn-${payload.subject}`,
          expectedVersion: "no_stream",
          events: [{ eventType: "channels.seller-market-evidence.withdrawn", payload }],
          context: sellerMarketEvidenceEventContext,
          wakeSourceContextName: "channels",
        });
      }),
    );
  }
  async function disconnect(
    input: ConnectionQuery,
    context: EventStoreContext,
    transaction?: PgQueryable,
    remoteRevocation?: "unconfirmed",
  ) {
    let revokeAfterCommit: Awaited<ReturnType<EbayConnectionServices["disconnectEffect"]>>;
    try {
      const checked = query(input);
      await loadOwned(
        transaction
          ? { readStream: (input) => deps.eventStore.readStreamInTransaction(transaction, input) }
          : deps.eventStore,
        checked.accountId,
        checked.connectionId,
      );
      const disconnected = await transact(
        input,
        async (db, state, version) => {
          revokeAfterCommit = undefined;
          const pairing = await latest(db, input.connectionId);
          if (pairing) await close(db, pairing);
          if (state.status !== "disconnected") {
            revokeAfterCommit = await deps.disconnectEffect?.(db, state, remoteRevocation);
            await withdrawEvidence(db, checked);
          }
          const newEvents = decideChannelConnection(state, { type: "DisconnectChannelConnection" });
          const storedEvents = newEvents.length
            ? await deps.eventStore.appendToStreamInTransaction(db, {
                streamId: `channels.connection-${input.connectionId}`,
                expectedVersion: version,
                events: newEvents.map(channelConnectionEventCodec.encode),
                context,
                wakeSourceContextName: "channels",
              })
            : [];
          return {
            state: newEvents.reduce(evolveChannelConnection, state),
            version: version + newEvents.length,
            newEvents,
            storedEvents,
          };
        },
        true,
        transaction,
      );
      // Only the caller whose own transaction recorded the disconnect calls the provider, with no
      // transaction open. A caller's transaction has not committed yet, so nothing is sent for it.
      if (!transaction) await revokeAfterCommit?.();
      return disconnected;
    } catch (error) {
      if (error instanceof ConnectorPairingError && error.code === "connection-not-found")
        throw new ChannelConnectionError("connection-not-found");
      throw error;
    }
  }
  const disconnectChannelConnection: ChannelConnectionServices["disconnectChannelConnection"] = (input, context) =>
    disconnect(input, context);
  // Internal callers must already hold the Connection epoch closure transaction.
  const disconnectChannelConnectionInTransaction = (
    db: PgQueryable,
    input: ConnectionQuery,
    context: EventStoreContext,
    remoteRevocation: "unconfirmed",
  ) => disconnect(input, context, db, remoteRevocation);
  /** The live grant behind a connector's token for this connection. Work still needs `withAuthority`. */
  async function verifyCredential(input: Readonly<{ token: string; connectionId: string }>) {
    const grant = await oauth().resolveToken(input.token);
    if (!grant || grant.connectionId !== input.connectionId) throw new ConnectorPairingError("invalid-credential");
    return grant;
  }
  async function withAuthority<T>(
    input: Readonly<{ token: string; connectionId: string; operation: ConnectorOperation }>,
    work: (authority: ConnectorAuthority, db: PgQueryable, accessExpiresAtMs: number) => Promise<T>,
    identify: Identify = ignoreIdentity,
  ): Promise<T> {
    const checked = connectorRecord(input, ["token", "connectionId", "operation"]);
    const token = connectorString(checked.token);
    const connectionId = connectorString(checked.connectionId);
    if (!connectorOperations.some((operation) => operation === checked.operation))
      throw new ConnectorPairingError("invalid-request");
    const grant = await verifyCredential({ token, connectionId });
    return transact({ accountId: grant.accountId, connectionId }, async (db, state) => {
      const current = await oauth().resolveToken(token);
      const authority = await readAuthorityLocked(db, { accountId: grant.accountId, connectionId }, state);
      if (
        !current?.accessExpiresAtMs ||
        current.grantId !== authority.grant?.grantId ||
        authority.pairingId !== grant.pairingId ||
        authority.inbound !== "live"
      )
        throw new ConnectorPairingError("invalid-credential");
      identify({ connectionId, pairingId: grant.pairingId });
      if (checked.operation !== "ingest" && !authority.claimReportAllowed)
        throw new ConnectorPairingError("authorization-refused");
      return work(authority, db, current.accessExpiresAtMs);
    });
  }
  async function exchange(input: unknown, identify: Identify = ignoreIdentity) {
    const exchanged = await oauth().exchange(input);
    const scope = {
      accountId: exchanged.grant.accountId,
      connectionId: exchanged.grant.connectionId,
    };
    const authority = await transact(scope, async (db, state) => {
      const current = await readAuthorityLocked(db, scope, state);
      if (current.inbound !== "live" || current.grant?.grantId !== exchanged.grant.grantId)
        throw new ConnectorPairingError("invalid-credential");
      const paired =
        input && typeof input === "object" && "grant_type" in input && input.grant_type === "authorization_code";
      await retryAfterConnectorRecovery(db, scope.connectionId, now().toISOString(), paired ? "paired" : "refresh");
      return current;
    });
    identify({ connectionId: authority.connectionId, pairingId: authority.pairingId });
    return { ...exchanged.tokens, connection_id: authority.connectionId };
  }
  async function revoke(token: string, identify: Identify = ignoreIdentity) {
    const grant = await oauth().resolveToken(token);
    if (!grant) throw new ConnectorPairingError("invalid-credential");
    await transact({ accountId: grant.accountId, connectionId: grant.connectionId }, async (db) => {
      const pairing = await latest(db, grant.connectionId);
      if (!pairing || pairing.grant_id !== grant.grantId || pairing.pairing_id !== grant.pairingId)
        throw new ConnectorPairingError("invalid-credential");
      identify({ connectionId: grant.connectionId, pairingId: grant.pairingId });
      await close(db, pairing);
    });
  }
  return {
    async startReadyToShipCanary(
      input: ConnectionQuery,
      actor: NonNullable<Awaited<ReturnType<ConnectorOAuthService["resolveSeller"]>>>,
      value: unknown,
    ): Promise<void> {
      if (
        !deps.readyToShipCanaryOwnerUserId ||
        actor.userId !== deps.readyToShipCanaryOwnerUserId ||
        actor.roleKey !== "owner" ||
        actor.agentGrant
      )
        throw new ConnectorPairingError("authorization-refused");
      await sellerAllowed(actor, input);
      try {
        assertCanaryHandoff(value);
      } catch {
        throw new ConnectorPairingError("invalid-request");
      }
      const {
        target: { connectionId, pairingId },
      } = value;
      if (connectionId !== input.connectionId) throw new ConnectorPairingError("authorization-refused");
      await transact(input, async (db, state) => {
        const authority = await readAuthorityLocked(db, input, state);
        if (
          state.providerKey !== "tcgplayer" ||
          state.status !== "active" ||
          authority.inbound !== "live" ||
          !authority.claimReportAllowed ||
          authority.pairingId !== pairingId ||
          authority.grant?.userId !== actor.userId
        )
          throw new ConnectorPairingError("authorization-refused");
        await armReadyToShipCanary(
          db,
          {
            connectionId: input.connectionId,
            pairingId,
            grantId: authority.grant.grantId,
          },
          value,
          now().toISOString(),
        );
      });
    },
    readAuthority,
    verifyCredential,
    withAuthority,
    async withGrantAuthority<T>(
      token: string,
      work: (authority: ConnectorAuthority, db: PgQueryable) => Promise<T>,
      identify: Identify = ignoreIdentity,
    ): Promise<T> {
      const grant = await oauth().resolveToken(connectorString(token));
      if (!grant) throw new ConnectorPairingError("invalid-credential");
      return withAuthority({ token, connectionId: grant.connectionId, operation: "claim" }, work, identify);
    },
    detail,
    createPairingCode,
    authorizePairing,
    validateAuthorization: (input: unknown) => oauth().validateAuthorization(input),
    unpair,
    disconnectChannelConnection,
    disconnectChannelConnectionInTransaction,
    exchange,
    revoke,
    register: (input: unknown) => oauth().register(input),
    resolveSeller: (request: Request) => oauth().resolveSeller(request),
    /**
     * The Pricing host port behind seller market evidence projection. Pricing calls it inside its own projection
     * transaction, where every projection-aware facade (this one included) routes queries to that transaction on the
     * Pricing database. Channels' own pool reads Channels' tables on a different database and backend.
     */
    resolveSellerMarketEvidenceSubject: (subject: string) =>
      resolveSellerMarketEvidenceSubject(deps.db.independentConnectionPool ?? deps.db, subject),
    publishSellerMarketEvidenceWithdrawals: publishEvidenceWithdrawals,
  };
}
export type ConnectorFeedServices = ReturnType<typeof createConnectorFeedRuntime>;
