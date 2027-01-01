import { currentAuthSessionIdOf, type ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { IdentityAuthMutationClient } from "../../../support/api-support/support";
import {
  confirmPasswordCredential,
  getPasswordCredentialByUserId,
  listPasskeyCredentials,
  lockSignInCredentials,
  readSignInClock,
  replacePasswordCredential,
  type SignInEvidence,
} from "../../../support/auth-support/store";
import type { AuthServices } from "../../../support/runtime-support/services";
import { passwordWeakness, type PasswordWeakness } from "../domain/password-strength";
import { endOtherSignIns } from "./other-sign-ins";

export type FirstProofIdentity = Pick<
  IdentityAuthMutationClient,
  "readContactProof" | "endAgentGrants" | "disablePasskeySignIn"
>;

export type ProvenContact = Readonly<{ type: "email" | "phone"; value: string }>;

/**
 * - `continue`: nothing had to end.
 * - `ended`: this proof is the User's first, and what was set up before it no longer signs anybody in.
 * - `refused`: the contact method was there before the first proof of another one, and nobody confirmed it since.
 *
 * It is also the evidence of the sign-in that follows.
 */
export type FirstProofDecision = Readonly<{ outcome: "continue" | "ended" | "refused" }> & SignInEvidence;

type FirstProof = Readonly<{
  proven_at: Date | string;
  unconfirmed_contact_ids: unknown;
  ended_earlier: boolean;
  settled_at: unknown;
}>;

/**
 * The rule for a person who proves an email or a phone. Until a User has proven
 * one, nobody knows who set it up, so the first proof decides whose it is:
 * unless the same browser is already signed in as that User, the User's
 * passkeys, linked logins, Sessions, extensions and agents from before end, and
 * the password waits until the person confirms or replaces it. A contact method
 * that an operator confirmed is verified, but the person has not proven it.
 *
 * Every way of proving a contact method calls this before it verifies the method
 * with Identity and before it starts a Session. One stored row decides which
 * proof was first, and any other proof is compared with it before anything
 * else. The row is written before anything ends and counts as settled only when
 * a sign-in follows, so a proof that stopped part way is finished, and told to
 * the person, by the next.
 */
export async function applyFirstProof(
  services: Pick<AuthServices, "db" | "pool" | "sessions">,
  identity: FirstProofIdentity,
  input: Readonly<{
    userId: string;
    contact: ProvenContact;
    /** Who the browser is signed in as, if anybody. */
    actor: ResolvedActor | null | undefined;
    context: EventStoreContext;
  }>,
): Promise<FirstProofDecision> {
  const { userId, actor, context } = input;
  // Read first: a proof recorded after this moment is one this request has not been compared with.
  const began = await readSignInClock(services.db);
  let proof = await readFirstProof(services.db, userId);
  if (!proof) {
    const known = await identity.readContactProof({ userId });
    if (known.provenByPerson ?? known.proven) return { outcome: "continue", since: began };
    const ownSession = actor?.userId === userId && !actor.agentGrant && currentAuthSessionIdOf(actor);
    const unconfirmed = known.contactMethods
      .filter((method) => method.type !== input.contact.type || method.value !== input.contact.value)
      .map((method) => method.contactMethodId);
    proof = await recordFirstProof(services, userId, ownSession ? null : unconfirmed);
  }

  if (await isUnconfirmed(identity, userId, input.contact, proof)) return { outcome: "refused", since: began };
  if (!isUnfinished(proof)) return { outcome: "continue", since: await readSignInClock(services.db) };

  // The database keeps microseconds; the next millisecond leaves out nothing from before the proof.
  const provenAt = new Date(new Date(proof.proven_at).getTime() + 1);
  await endOtherSignIns(services, { userId, startedBefore: provenAt, context });
  await identity.endAgentGrants({ userId, grantedBefore: provenAt.toISOString() });
  if ((await listPasskeyCredentials(services.db, userId)).length === 0) await identity.disablePasskeySignIn({ userId });
  return { outcome: "ended", since: await readSignInClock(services.db), finishesFirstProof: true };
}

/** Whether a contact method was there before the first proof of another one and nobody has confirmed it since. */
async function isUnconfirmed(
  identity: Pick<FirstProofIdentity, "readContactProof">,
  userId: string,
  contact: ProvenContact,
  proof: FirstProof,
) {
  const unconfirmedIds = Array.isArray(proof.unconfirmed_contact_ids) ? proof.unconfirmed_contact_ids : [];
  if (unconfirmedIds.length === 0) return false;
  const { contactMethods } = await identity.readContactProof({ userId });
  const own = contactMethods.find((method) => method.type === contact.type && method.value === contact.value);
  if (!own || !unconfirmedIds.includes(own.contactMethodId)) return false;
  return (
    !own.verified || (own.confirmedAt != null && Date.parse(own.confirmedAt) <= new Date(proof.proven_at).getTime())
  );
}

/** Whether a first proof ended what came before it and no sign-in has followed yet. */
function isUnfinished(proof: FirstProof | null) {
  return proof !== null && proof.ended_earlier && !proof.settled_at;
}

export async function isFirstProofUnfinished(db: PgQueryable, userId: string) {
  return isUnfinished(await readFirstProof(db, userId));
}
/**
 * An emailed proof that comes with a password answers for one that was set
 * aside: the same password is back in use, another one takes its place unless
 * it is too easy to guess. Says why then, and nothing changes.
 */
export async function answerSetAsidePassword(
  services: Pick<AuthServices, "auth" | "db" | "pool">,
  params: Readonly<{ userId: string; password: string }>,
): Promise<PasswordWeakness | null> {
  const stored = await getPasswordCredentialByUserId(services.db, params.userId);
  if (!stored?.set_aside_at) return null;
  const { userId } = params;
  const verifiedHash = stored.secret_hash;
  if ((await services.auth.verifyPassword(params.password, verifiedHash)).valid) {
    await confirmPasswordCredential(services.db, { userId, verifiedHash });
    return null;
  }
  const weakness = passwordWeakness(params.password);
  if (weakness) return weakness;
  const secretHash = await services.auth.hashPassword(params.password);
  await withPgTransaction(
    services.pool,
    (db) => replacePasswordCredential(db, { userId, verifiedHash, credentialId: stored.credential_id, secretHash }),
    { isolationLevel: "read committed" },
  );
  return null;
}

/** Tells the page a sign-in lands on that what was set up before no longer counts, so it can say so. */
export function withFirstProof<Result extends object>(result: Result, proof: FirstProofDecision | null) {
  return proof?.outcome === "ended" ? { ...result, firstProof: true as const } : result;
}

async function readFirstProof(db: PgQueryable, userId: string): Promise<FirstProof | null> {
  const result = await db.query<FirstProof>(
    `SELECT proven_at, unconfirmed_contact_ids, ended_earlier, settled_at
     FROM auth_first_contact_proofs WHERE user_id = $1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

/**
 * Records the first proof, once, together with everything Auth itself keeps that
 * it ends, and returns the row that counts. `unconfirmed` is null for a proof
 * made where the person is signed in, which ends nothing.
 */
function recordFirstProof(services: Pick<AuthServices, "pool">, userId: string, unconfirmed: readonly string[] | null) {
  return withPgTransaction(
    services.pool,
    async (db) => {
      await lockSignInCredentials(db, userId);
      const recorded = await db.query(
        `INSERT INTO auth_first_contact_proofs
           (user_id, proven_at, unconfirmed_contact_ids, ended_earlier, settled_at)
         VALUES ($1, clock_timestamp(), $2::jsonb, $3, CASE WHEN $3 THEN NULL ELSE now() END)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [userId, JSON.stringify(unconfirmed ?? []), unconfirmed !== null],
      );
      if (recorded.rows.length > 0 && unconfirmed) {
        await db.query("UPDATE identity_password_credentials SET set_aside_at = now() WHERE user_id = $1", [userId]);
        await db.query("DELETE FROM identity_passkey_lookup WHERE user_id = $1", [userId]);
        await db.query("DELETE FROM identity_passkey_credentials WHERE user_id = $1", [userId]);
        await db.query("DELETE FROM identity_ucp_oauth_authorization_codes WHERE user_id = $1", [userId]);
        await db.query(
          `UPDATE auth_connector_grants
           SET revoked_at = now(), revision = revision + 1, code_hash = NULL, access_hash = NULL, refresh_hash = NULL
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId],
        );
      }
      return (await readFirstProof(db, userId))!;
    },
    { isolationLevel: "read committed" },
  );
}

type SocialLogin = Readonly<{ providerName: string; providerSubject: string }>;

/** Whether a linked login was linked before the User's first proof, so that it no longer signs anybody in. */
export async function isEndedSocialLogin(
  db: PgQueryable,
  user: Readonly<{ user_id: string; social_login_links?: unknown }>,
  login: SocialLogin,
): Promise<boolean> {
  const proof = await readFirstProof(db, user.user_id);
  if (!proof?.ended_earlier) return false;
  const links = (Array.isArray(user.social_login_links) ? user.social_login_links : []) as readonly (SocialLogin &
    Readonly<{ linkedAt?: string }>)[];
  const link = links.find(
    (each) => each.providerName === login.providerName && each.providerSubject === login.providerSubject,
  );
  return !link?.linkedAt || Date.parse(link.linkedAt) <= new Date(proof.proven_at).getTime();
}
