import { currentAuthSessionIdOf, type ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { IdentityAuthMutationClient } from "../../../support/api-support/support";
import {
  confirmPasswordCredential,
  getPasswordCredentialByUserId,
  listPasskeyCredentials,
  lockSignInCredentials,
  replacePasswordCredential,
} from "../../../support/auth-support/store";
import type { AuthServices } from "../../../support/runtime-support/services";
import { endOtherSignIns } from "./other-sign-ins";

export type FirstProofIdentity = Pick<
  IdentityAuthMutationClient,
  "readContactProof" | "endAgentGrants" | "disablePasskeySignIn"
>;

export type ProvenContact = Readonly<{ type: "email" | "phone"; value: string }>;

/**
 * - `continue`: nothing had to end.
 * - `ended`: this proof is the User's first, and what was set up before it no longer signs anybody in.
 * - `refused`: the contact method was entered before the first proof and nobody confirmed it since.
 */
export type FirstProofOutcome = "continue" | "ended" | "refused";

type FirstProof = Readonly<{ proven_at: Date | string; unconfirmed_contact_ids: unknown; settled_at: unknown }>;

/**
 * The rule for a person who proves an email or a phone. Until a User has proven
 * one, nobody knows who set it up, so the first proof decides whose it is:
 * unless the same browser is already signed in as that User, the User's
 * passkeys, linked logins, Sessions, extensions and agents from before end, and
 * the password waits until the person confirms or replaces it.
 *
 * Every way of proving a contact method calls this before it verifies the method
 * with Identity and before it starts a Session. The proof is recorded before
 * anything ends, so one that stopped part way is finished by the next.
 */
export async function applyFirstProof(
  services: Pick<AuthServices, "db" | "pool" | "sessions">,
  identity: FirstProofIdentity,
  input: Readonly<{
    userId: string;
    contact: ProvenContact;
    /** Whether the contact method is already known to be verified. */
    verified: boolean;
    /** Who the browser is signed in as, if anybody. */
    actor: ResolvedActor | null | undefined;
    context: EventStoreContext;
  }>,
): Promise<FirstProofOutcome> {
  const { userId, context } = input;
  if (input.verified) return "continue";

  let proof = await readFirstProof(services.db, userId);
  if (!proof?.settled_at) {
    if (!proof) {
      const { actor } = input;
      const ownSession = actor?.userId === userId && !actor.agentGrant && currentAuthSessionIdOf(actor);
      if (ownSession) return "continue";
      const known = await identity.readContactProof({ userId });
      if (known.proven) return "continue";
      const unconfirmed = known.contactMethods
        .filter((method) => method.type !== input.contact.type || method.value !== input.contact.value)
        .map((method) => method.contactMethodId);
      proof = await recordFirstProof(services, userId, unconfirmed);
    }
    // The database keeps microseconds; the next millisecond leaves out nothing from before the proof.
    const provenAt = new Date(new Date(proof.proven_at).getTime() + 1);
    await endOtherSignIns(services, { userId, startedBefore: provenAt, context });
    await identity.endAgentGrants({ userId, grantedBefore: provenAt.toISOString() });
    if ((await listPasskeyCredentials(services.db, userId)).length === 0)
      await identity.disablePasskeySignIn({ userId });
    await services.db.query("UPDATE auth_first_contact_proofs SET settled_at = now() WHERE user_id = $1", [userId]);
    return "ended";
  }

  const unconfirmedIds = Array.isArray(proof.unconfirmed_contact_ids) ? proof.unconfirmed_contact_ids : [];
  if (unconfirmedIds.length === 0) return "continue";
  const { contactMethods } = await identity.readContactProof({ userId });
  const own = contactMethods.find(
    (method) => method.type === input.contact.type && method.value === input.contact.value,
  );
  return own && !own.verified && unconfirmedIds.includes(own.contactMethodId) ? "refused" : "continue";
}

/**
 * An emailed proof that comes with a password answers for one that was set
 * aside: the same password is back in use, another one takes its place.
 */
export async function answerSetAsidePassword(
  services: Pick<AuthServices, "auth" | "db" | "pool">,
  params: Readonly<{ userId: string; password: string }>,
) {
  const stored = await getPasswordCredentialByUserId(services.db, params.userId);
  if (!stored?.set_aside_at) return;
  const { userId } = params;
  const verifiedHash = stored.secret_hash;
  if ((await services.auth.verifyPassword(params.password, verifiedHash)).valid) {
    await confirmPasswordCredential(services.db, { userId, verifiedHash });
    return;
  }
  const secretHash = await services.auth.hashPassword(params.password);
  await withPgTransaction(
    services.pool,
    (db) => replacePasswordCredential(db, { userId, verifiedHash, credentialId: stored.credential_id, secretHash }),
    { isolationLevel: "read committed" },
  );
}

/** Tells the page a sign-in lands on that what was set up before no longer counts, so it can say so. */
export function withFirstProof<Result extends object>(result: Result, outcome: FirstProofOutcome) {
  return outcome === "ended" ? { ...result, firstProof: true as const } : result;
}

async function readFirstProof(db: PgQueryable, userId: string): Promise<FirstProof | null> {
  const result = await db.query<FirstProof>(
    "SELECT proven_at, unconfirmed_contact_ids, settled_at FROM auth_first_contact_proofs WHERE user_id = $1",
    [userId],
  );
  return result.rows[0] ?? null;
}

/** Records the proof once, together with everything Auth itself keeps that it ends. */
function recordFirstProof(services: Pick<AuthServices, "pool">, userId: string, unconfirmed: readonly string[]) {
  return withPgTransaction(
    services.pool,
    async (db) => {
      await lockSignInCredentials(db, userId);
      const recorded = await db.query(
        `INSERT INTO auth_first_contact_proofs (user_id, proven_at, unconfirmed_contact_ids)
         VALUES ($1, clock_timestamp(), $2::jsonb)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [userId, JSON.stringify(unconfirmed)],
      );
      if (recorded.rows.length > 0) {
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
  if (!proof) return false;
  const links = (Array.isArray(user.social_login_links) ? user.social_login_links : []) as readonly (SocialLogin &
    Readonly<{ linkedAt?: string }>)[];
  const link = links.find(
    (each) => each.providerName === login.providerName && each.providerSubject === login.providerSubject,
  );
  return !link?.linkedAt || Date.parse(link.linkedAt) <= new Date(proof.proven_at).getTime();
}
