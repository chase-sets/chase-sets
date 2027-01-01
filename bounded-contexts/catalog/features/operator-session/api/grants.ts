import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createInMemoryRateLimiter } from "@chase-sets/http/rate-limit";
import {
  resolveRolePermissions,
  type OperatorAuthority,
  type OperatorAuthorityDecision,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import { recordEventsOnceKept } from "../../../support/runtime-support/kept-events";
import { observationWriteLockId, withOperatorSessionBackend } from "./operation";
import { OperatorSessionRequestError, readGrantBearer, requireEmptyBody } from "./request";
import {
  createMarketObservationRoutes,
  type CatalogObservationRequestSource,
  type MarketObservationDeps,
} from "./market-observations";
import {
  createTcgplayerSetNameObservationPost,
  type TcgplayerSetNameObservationRecorder,
  type TcgplayerSetNameRequestAnswer,
} from "./set-name-observations";
import {
  createTcgplayerSealedProductObservationPost,
  type TcgplayerSealedProductObservationRecorder,
  type TcgplayerSealedRequestAnswer,
} from "./sealed-product-observations";

type Action = "metadata" | "mint" | "disconnect" | "unpair";
type GrantRow = { id: string; active: boolean; created_at: Date; last_used_at: Date; idle_expires_at: Date };
type GrantAuthorizationRow = { id: string; creator_user_id: string; creator_membership_id: string };
export type OperatorGrantCreator = Readonly<{ userId: string; membershipId: string }>;
export type CatalogOperatorAuthority = Readonly<{
  forActor: OperatorAuthority;
  forGrantCreator: (creator: OperatorGrantCreator) => Promise<OperatorAuthorityDecision>;
}>;
const invalid = () => new OperatorSessionRequestError("grant-invalid", 401);
const authorityLost = () => new OperatorSessionRequestError("authority-lost", 403);
const authorityUnavailable = () => new OperatorSessionRequestError("authority-unavailable", 503);
function grantsCatalogManage(
  decision: OperatorAuthorityDecision,
): decision is Extract<OperatorAuthorityDecision, { kind: "granted" }> {
  return (
    decision.kind === "granted" &&
    decision.roleKey === "platform-admin" &&
    resolveRolePermissions(decision.roleKey).includes("catalog.manage")
  );
}
function authorityDecisionUnavailable(decision: unknown): boolean {
  if (!decision || typeof decision !== "object") return true;
  const kind = (decision as { kind?: unknown }).kind;
  return kind !== "granted" && kind !== "denied";
}

export type OperatorObservationRecorders = Readonly<{
  tcgplayerSetNames?: TcgplayerSetNameObservationRecorder;
  answerTcgplayerSetNameRequest?: TcgplayerSetNameRequestAnswer;
  tcgplayerSealedProducts?: TcgplayerSealedProductObservationRecorder;
  answerTcgplayerSealedRequest?: TcgplayerSealedRequestAnswer;
}>;

export function createOperatorSessionGrants(
  pool: PgTransactionalPool,
  catalogOperatorAuthority?: Pick<CatalogOperatorAuthority, "forActor" | "forGrantCreator">,
  observationRecorders: OperatorObservationRecorders = {},
  marketObservations?: Omit<MarketObservationDeps, "authorizeObservationGrant">,
  catalogObservationRequests?: CatalogObservationRequestSource,
) {
  const globalLimit = createInMemoryRateLimiter({ max: 120, windowMs: 60_000, maxBuckets: 1 });
  const grantLimit = createInMemoryRateLimiter({ max: 6, windowMs: 60_000 });
  let operations = 0;
  function limited(seconds = 1) {
    return Response.json(
      { code: "rate-limited" },
      { status: 429, headers: { "Retry-After": String(seconds), "Cache-Control": "no-store" } },
    );
  }
  async function revoke(db: PgQueryable, reason: "disconnect" | "replaced") {
    await db.query(
      `UPDATE catalog_operator_session_grants SET revoked_at = clock_timestamp(), revoke_reason = $1 WHERE revoked_at IS NULL`,
      [reason],
    );
  }
  /**
   * Refuses a grant that nobody has or that was ended, without the lock. A grant past its idle time passes:
   * the request that holds the lock may be renewing it, so only a read under the lock can say that it ran out.
   */
  async function requireUnendedGrant(hash: Buffer) {
    const result = await pool.query(
      `SELECT id FROM catalog_operator_session_grants WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hash],
    );
    if (!result.rows[0]) throw invalid();
  }
  async function authenticate(db: PgQueryable, hash: Buffer) {
    const result = await db.query<{ id: string }>(
      `SELECT id FROM catalog_operator_session_grants WHERE token_hash = $1 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at`,
      [hash],
    );
    if (!result.rows[0]) throw invalid();
    return result.rows[0].id;
  }
  async function revokeForLostAuthority(db: PgTransactionalPool, id: string, hash: Buffer) {
    await withPgTransaction(db, async (tx) => {
      await tx.query(
        `UPDATE catalog_operator_session_grants
            SET revoked_at = clock_timestamp(), revoke_reason = 'authority-lost'
          WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL
          RETURNING id`,
        [id, hash],
      );
    });
  }
  async function authorizeObservationGrant(request: Request) {
    const bearer = readGrantBearer(request);
    const hash = createHash("sha256").update(bearer, "ascii").digest();
    await requireUnendedGrant(hash);
    return withOperatorSessionBackend(pool, async (bound) => {
      const result = await bound.query<GrantAuthorizationRow>(
        `SELECT id, creator_user_id, creator_membership_id
           FROM catalog_operator_session_grants
          WHERE token_hash = $1 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at`,
        [hash],
      );
      const grant = result.rows[0];
      if (!grant) throw invalid();

      let decision: OperatorAuthorityDecision;
      try {
        if (!catalogOperatorAuthority?.forGrantCreator) throw new Error("catalog-operator-authority-unavailable");
        decision = await catalogOperatorAuthority.forGrantCreator({
          userId: grant.creator_user_id,
          membershipId: grant.creator_membership_id,
        });
      } catch {
        throw authorityUnavailable();
      }
      if (decision?.kind === "denied" && decision.reason === "authority-unavailable") {
        throw authorityUnavailable();
      }
      if (authorityDecisionUnavailable(decision)) throw authorityUnavailable();
      if (!grantsCatalogManage(decision)) {
        await revokeForLostAuthority(bound, grant.id, hash);
        throw authorityLost();
      }

      const renewed = await withPgTransaction(bound, async (db) =>
        db.query<{ id: string }>(
          `UPDATE catalog_operator_session_grants
              SET last_used_at = clock_timestamp(), idle_expires_at = clock_timestamp() + interval '30 days'
            WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at
            RETURNING id`,
          [grant.id, hash],
        ),
      );
      if (!renewed.rows[0]) throw invalid();
      return {
        grantId: grant.id,
        creatorUserId: grant.creator_user_id,
        creatorMembershipId: grant.creator_membership_id,
      };
    });
  }
  function serializeObservationWrites<T>(work: (bound: PgTransactionalPool) => Promise<T>) {
    return recordEventsOnceKept((write) => withOperatorSessionBackend(pool, write, observationWriteLockId), work);
  }
  return {
    authorizeObservationGrant,
    marketObservations: createMarketObservationRoutes(
      {
        ...(marketObservations ?? {
          requestSource: undefined,
          store: createPostgresEventStore({ pool }),
          databaseNow: async () => {
            const result = await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now");
            return result.rows[0]!.now.toISOString();
          },
        }),
        authorizeObservationGrant,
      },
      catalogObservationRequests,
    ),
    recordTcgplayerSealedProductObservations: createTcgplayerSealedProductObservationPost({
      authorizeObservationGrant,
      record: observationRecorders.tcgplayerSealedProducts,
      answer: observationRecorders.answerTcgplayerSealedRequest,
      serializeWrites: serializeObservationWrites,
    }),
    recordTcgplayerSetNameObservations: createTcgplayerSetNameObservationPost({
      authorizeObservationGrant,
      record: observationRecorders.tcgplayerSetNames,
      answer: observationRecorders.answerTcgplayerSetNameRequest,
      serializeWrites: serializeObservationWrites,
    }),
    async execute(action: Action, request: Request, actor?: ResolvedActor | null): Promise<Response> {
      let admitted = false;
      try {
        const hash =
          action === "unpair" ? createHash("sha256").update(readGrantBearer(request), "ascii").digest() : null;
        // Before the limits, so that what is refused here neither counts nor takes a place.
        if (hash) await requireUnendedGrant(hash);
        const global = globalLimit.check("operator-session");
        if (global.limited) return limited(global.retryAfterSeconds);
        if (operations >= 4) return limited();
        operations++;
        admitted = true;
        if (action !== "metadata") await requireEmptyBody(request);
        const result = await withOperatorSessionBackend(pool, async (bound) => {
          if (action === "metadata") {
            const grant = (
              await bound.query<GrantRow>(
                `SELECT id, created_at, last_used_at, idle_expires_at, (revoked_at IS NULL AND clock_timestamp() < idle_expires_at) AS active
                 FROM catalog_operator_session_grants ORDER BY (revoked_at IS NULL) DESC, created_at DESC, id DESC LIMIT 1`,
              )
            ).rows[0];
            return {
              revision: 0,
              storedAt: null,
              browserExpiresAt: null,
              custodyAvailable: false,
              grant: grant
                ? {
                    active: grant.active,
                    createdAt: grant.created_at.toISOString(),
                    idleExpiresAt: grant.idle_expires_at.toISOString(),
                    lastUsedAt: grant.last_used_at.toISOString(),
                  }
                : null,
            };
          }
          if (action === "mint") {
            if (!actor) throw new OperatorSessionRequestError("forbidden", 403);
            let authority: OperatorAuthorityDecision;
            try {
              if (!catalogOperatorAuthority?.forActor) throw new Error("catalog-operator-authority-unavailable");
              authority = await catalogOperatorAuthority.forActor(actor);
            } catch {
              throw authorityUnavailable();
            }
            if (authorityDecisionUnavailable(authority)) throw authorityUnavailable();
            if (authority.kind === "denied" && authority.reason === "authority-unavailable") {
              throw authorityUnavailable();
            }
            if (!grantsCatalogManage(authority)) throw new OperatorSessionRequestError("forbidden", 403);
            const bearer = randomBytes(32).toString("base64url");
            return withPgTransaction(bound, async (db) => {
              await revoke(db, "replaced");
              const inserted = await db.query<{ idle_expires_at: Date }>(
                `WITH instant AS (SELECT clock_timestamp() AS t)
                 INSERT INTO catalog_operator_session_grants
                   (id, token_hash, creator_user_id, creator_membership_id, created_at, last_used_at, idle_expires_at)
                 SELECT $1, $2, $3, $4, t, t, t + interval '30 days' FROM instant RETURNING idle_expires_at`,
                [randomUUID(), createHash("sha256").update(bearer, "ascii").digest(), actor.userId, actor.membershipId],
              );
              return { grant: bearer, idleExpiresAt: inserted.rows[0]!.idle_expires_at.toISOString() };
            });
          }
          if (action === "disconnect") {
            return withPgTransaction(bound, async (db) => {
              await revoke(db, "disconnect");
              return { outcome: "cleared" as const, revision: 0 };
            });
          }
          if (!hash) throw invalid();
          const id = await authenticate(bound, hash);
          const grant = grantLimit.check(id);
          if (grant.limited) return limited(grant.retryAfterSeconds);
          return withPgTransaction(bound, async (db) => {
            const revoked = await db.query(
              `UPDATE catalog_operator_session_grants SET revoked_at = clock_timestamp(), revoke_reason = 'unpair'
               WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at RETURNING id`,
              [id, hash],
            );
            if (!revoked.rows.length) throw invalid();
            return { outcome: "revoked" as const };
          });
        });
        if (result instanceof Response) return result;
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        const failure =
          error instanceof OperatorSessionRequestError
            ? error
            : new OperatorSessionRequestError("custody-unavailable", 503);
        return Response.json(
          { code: failure.code },
          { status: failure.status, headers: { "Cache-Control": "no-store" } },
        );
      } finally {
        if (admitted) operations--;
      }
    },
  };
}
