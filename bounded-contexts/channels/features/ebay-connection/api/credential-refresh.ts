import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  isDamagedCredential,
  type ChannelCredentialEnvelope,
  type ChannelOAuthTokenSet,
} from "../../credentials/domain/contracts";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { ChannelHealthObservation, ConnectionHealthServices } from "../../connection-health/domain/contracts";
import { healthDigest } from "../../connection-health/domain/identity";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { EbayConnectionError } from "../domain/oauth";
import { credentialDueAt, ebayMaintenanceRevision } from "../domain/credential-maintenance";
import { createRefreshSchedule, scheduleCredentialRefresh, type RefreshClaim } from "../read-model/refresh-schedule";
import type { EbayOAuthProvider } from "./provider";

export type CurrentEbayCredential = <T>(
  target: Readonly<{ accountId: string; connectionId: string }>,
  expectedGeneration: number,
  work: (db: PgQueryable, envelope: ChannelCredentialEnvelope, tokens: ChannelOAuthTokenSet) => Promise<T>,
  transaction?: PgQueryable,
) => Promise<T>;
export type CurrentEbayEnvelope = <T>(
  target: Readonly<{ accountId: string; connectionId: string }>,
  expectedGeneration: number,
  work: (db: PgQueryable, envelope: ChannelCredentialEnvelope) => Promise<T>,
  transaction?: PgQueryable,
) => Promise<T>;

class RefreshHealthRefused extends Error {}

const seedPage = 100;
type UnscheduledCredential = Readonly<{
  account_id: string;
  connection_id: string;
  token_generation: string;
  tenant_id: EventStoreContext["tenantId"];
  for_account_id: EventStoreContext["audit"]["forAccountId"];
}>;

// No executable eBay response has terminal authority. The injected classifier permits labeled synthetic controls.
export function createEbayCredentialRefresh(deps: {
  db: PgTransactionalPool;
  now: () => Date;
  health: ConnectionHealthServices;
  provider: EbayOAuthProvider | null;
  environment: ChannelEnvironment | null;
  credentials: ReturnType<typeof createChannelCredentialRuntime>;
  current: CurrentEbayCredential;
  currentEnvelope: CurrentEbayEnvelope;
  classifyFailure?: (error: unknown) => "retryable" | "terminal";
}) {
  const schedule = createRefreshSchedule(deps.db, deps.now);
  async function observe(db: PgQueryable, claim: RefreshClaim, success: boolean) {
    const snapshot = await deps.health.readConnectionHealth(
      {
        connectionId: claim.connection_id,
        accountId: claim.account_id,
      },
      db,
    );
    const previous = snapshot.health.reasons.find((reason) => reason.reasonCode === "credential");
    // A new failure after recovery opens a new reason episode. Retries and matching recovery
    // retain that episode across token changes; work-cycle identity remains independent.
    const fingerprint =
      previous && (success || previous.state !== "closed")
        ? previous.fingerprint
        : healthDigest(["ebay-credential-reason", claim.connection_id, (previous?.generation ?? 0) + 1]);
    const observation: ChannelHealthObservation = {
      schemaVersion: "ChannelHealthObservation/v1",
      sourceKind: "credential",
      reasonCode: "credential",
      sourceWorkId: healthDigest([
        "ebay-credential-refresh",
        claim.connection_id,
        Number(claim.token_generation),
        ebayMaintenanceRevision,
        Number(claim.schedule_generation),
      ]),
      sourceAttempt: claim.attempt,
      resultOrdinal: 1,
      policyRevision: snapshot.health.policyRevision,
      evaluationGeneration: snapshot.health.evaluationGeneration,
      connectionId: claim.connection_id,
      fingerprint,
      outcome: success ? "success" : "failure",
      occurredAt: deps.now().toISOString(),
    };
    await db.query(
      `INSERT INTO channels_ebay_credential_refresh_outcomes
      (connection_id,token_generation,schedule_generation,attempt,observation) VALUES ($1,$2,$3,$4,$5)`,
      [
        claim.connection_id,
        claim.token_generation,
        claim.schedule_generation,
        claim.attempt,
        JSON.stringify(observation),
      ],
    );
    const submission = await deps.health.submitObservation(observation, claim.context, db);
    if (submission.outcome !== "accepted" && submission.outcome !== "replayed")
      throw new RefreshHealthRefused(submission.outcome);
  }
  async function initialize(
    db: PgQueryable,
    envelope: ChannelCredentialEnvelope,
    tokens: ChannelOAuthTokenSet | null,
    context: EventStoreContext,
  ) {
    const admitted = await scheduleCredentialRefresh(db, envelope, tokens, context, deps.now());
    if (!admitted)
      await observe(
        db,
        {
          connection_id: envelope.connectionId,
          account_id: envelope.accountId,
          token_generation: String(envelope.tokenGeneration),
          schedule_generation: "1",
          attempt: 1,
          lease_id: "initial-admission",
          context,
        },
        false,
      );
  }
  /** OAuth connections that predate the schedule, or whose first health report was refused. */
  async function unscheduled(after: string) {
    const missing = await deps.db.query<UnscheduledCredential>(
      `SELECT c.account_id,c.connection_id,c.token_generation,e.tenant_id,e.for_account_id
      FROM channels_connection_credentials c
      JOIN channels_ebay_seller_bindings b ON b.current_connection_id=c.connection_id AND b.credential_reference=c.row_id
      JOIN event_store_events e ON e.stream_id='channels.connection-' || c.connection_id AND e.stream_version=1
      WHERE c.provider_key='ebay' AND c.environment=$1 AND c.connection_id>$2
        AND NOT EXISTS (SELECT 1 FROM channels_ebay_credential_refresh r WHERE r.connection_id=c.connection_id)
      ORDER BY c.connection_id LIMIT ${seedPage}`,
      [deps.environment, after],
    );
    return missing.rows;
  }
  /** The seller is asked to renew access, so the job itself has not failed. An operator still sees it here. */
  function reportDamage(connectionId: string) {
    console.warn("[channels] a stored eBay credential is damaged; the seller must renew access", { connectionId });
  }
  /** Schedules one from encrypted custody, under the physical seller-binding fence, without resetting a retained cycle. */
  async function seed(row: UnscheduledCredential) {
    const target = { accountId: row.account_id, connectionId: row.connection_id };
    const generation = Number(row.token_generation);
    const admit = async (db: PgQueryable, envelope: ChannelCredentialEnvelope, tokens: ChannelOAuthTokenSet | null) => {
      const existing = await db.query("SELECT 1 FROM channels_ebay_credential_refresh WHERE connection_id=$1", [
        row.connection_id,
      ]);
      if (existing.rows.length) return false;
      await initialize(db, envelope, tokens, {
        tenantId: row.tenant_id,
        audit: { performedByUserId: "usr_channels_worker", forAccountId: row.for_account_id },
      });
      return true;
    };
    try {
      try {
        await withPgTransaction(deps.db, (db) => deps.current(target, generation, admit, db));
      } catch (error) {
        if (!isDamagedCredential(error)) throw error;
        const settled = await withPgTransaction(deps.db, (db) =>
          deps.currentEnvelope(target, generation, (db, envelope) => admit(db, envelope, null), db),
        );
        if (settled) reportDamage(row.connection_id);
      }
    } catch (error) {
      // Refused seed admission has rolled back. Leave it missing for a later sweep/resume.
      if (error instanceof RefreshHealthRefused) return;
      if (!(error instanceof EbayConnectionError) || error.code !== "stale-authorization") throw error;
    }
  }
  return {
    initialize,
    claim: schedule.claim,
    async process(claim: RefreshClaim) {
      if (!deps.provider) return false;
      let retained: ChannelOAuthTokenSet | "damaged" | null;
      try {
        retained = await deps.current(
          { accountId: claim.account_id, connectionId: claim.connection_id },
          Number(claim.token_generation),
          async (db, _envelope, tokens) => {
            if (!(await schedule.lock(db, claim))) return null;
            const snapshot = await deps.health.readConnectionHealth(
              { accountId: claim.account_id, connectionId: claim.connection_id },
              db,
            );
            return snapshot.connection.status === "paused" ? null : tokens;
          },
        );
      } catch (error) {
        if (error instanceof EbayConnectionError && error.code === "stale-authorization") return false;
        if (isDamagedCredential(error)) retained = "damaged";
        else {
          // eBay was not asked, so this says nothing about the seller's grant. The claim keeps its attempt.
          throw error;
        }
      }
      if (!retained) return false;
      let result: { tokens: ChannelOAuthTokenSet } | { terminal: boolean };
      try {
        result =
          retained === "damaged"
            ? { terminal: true }
            : { tokens: await deps.provider.refresh(retained, AbortSignal.timeout(20000)) };
      } catch (error) {
        result = { terminal: deps.classifyFailure?.(error) === "terminal" };
      }
      try {
        const settled = await withPgTransaction(deps.db, async (db) =>
          deps.currentEnvelope(
            { accountId: claim.account_id, connectionId: claim.connection_id },
            Number(claim.token_generation),
            async (db, envelope) => {
              if (!(await schedule.lock(db, claim))) return false;
              if ("tokens" in result && credentialDueAt(result.tokens, deps.now())) {
                const after = await deps.credentials.replace(db, envelope, result.tokens, deps.now().toISOString());
                await observe(db, claim, true);
                await scheduleCredentialRefresh(db, after, result.tokens, claim.context, deps.now(), claim);
              } else {
                await observe(db, claim, false);
                await schedule.fail(db, claim, "tokens" in result || result.terminal);
              }
              return true;
            },
            db,
          ),
        );
        if (settled && retained === "damaged") reportDamage(claim.connection_id);
        return settled;
      } catch (error) {
        // A refused observation rolls back custody, journal and schedule together. Keep the
        // leased attempt/cycle for recovery, including when pause races the provider response.
        if (error instanceof RefreshHealthRefused) return false;
        if (error instanceof EbayConnectionError && error.code === "stale-authorization") return false;
        throw error;
      }
    },
    /** Every connection has its turn, whatever happens to another one. Then the job reports the first failure. */
    async sweep() {
      if (!deps.provider) return 0;
      const failures: unknown[] = [];
      const failed = (connectionId: string, error: unknown) => {
        // An error's message may hold provider text, so only its name and code are logged.
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        console.warn("[channels] an eBay credential could not be renewed", {
          connectionId,
          error: error instanceof Error ? error.name : "unknown",
          ...(typeof code === "string" ? { code } : {}),
        });
        failures.push(error);
      };
      let after: string | null = "";
      while (after !== null) {
        const missing = await unscheduled(after);
        for (const row of missing) await seed(row).catch((error: unknown) => failed(row.connection_id, error));
        after = missing.length === seedPage ? missing.at(-1)!.connection_id : null;
      }
      let processed = 0;
      for (let count = 0; count < 100; count++) {
        const claim = await schedule.claim();
        if (!claim) break;
        try {
          if (await this.process(claim)) processed++;
        } catch (error) {
          failed(claim.connection_id, error);
        }
      }
      if (failures.length) throw failures[0];
      return processed;
    },
    async replay(connectionId: string) {
      const rows = await deps.db.query<{
        observation: ChannelHealthObservation;
        tenant_id: EventStoreContext["tenantId"];
        for_account_id: EventStoreContext["audit"]["forAccountId"];
      }>(
        `SELECT o.observation, e.tenant_id, e.for_account_id FROM channels_ebay_credential_refresh_outcomes o
        JOIN LATERAL (SELECT tenant_id,for_account_id FROM event_store_events WHERE stream_id=$2
          ORDER BY stream_version LIMIT 1) e ON true
        WHERE o.connection_id=$1 ORDER BY o.token_generation,o.schedule_generation,o.attempt`,
        [connectionId, `channels.connection-${connectionId}`],
      );
      return Promise.all(
        rows.rows.map(({ observation, tenant_id, for_account_id }) =>
          deps.health.submitObservation(observation, {
            tenantId: tenant_id,
            audit: { performedByUserId: "usr_channels_worker", forAccountId: for_account_id },
          }),
        ),
      );
    },
  };
}
