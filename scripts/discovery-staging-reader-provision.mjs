import { requireRestrictedDiscoverySuggestionReader } from "../bounded-contexts/discovery/features/search/read-model/suggestion-reader-owner-install.ts";
import {
  readDiscoverySuggestionReaderSiblings,
  requireDiscoverySuggestionReaderSiblingBoundary,
} from "../bounded-contexts/discovery/features/search/read-model/suggestion-reader-sibling-boundary.ts";
import { readDiscoveryStagingReaderSiblingAcl } from "./discovery-staging-reader-sibling-acl.mjs";

const database = "chase_sets_staging_discovery";
const stateKey = "landing/staging.tfstate";
const lifecycleLock = "discovery-suggestion-reader-view-lifecycle";
const digest = /^[a-f0-9]{64}$/u;
const clusterId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const credentialName = /^discovery-suggestion-reader-[a-f0-9]{16}$/u;

export const discoveryStagingReaderRole = "cs_staging_discovery_suggestion_reader";

const adminSession = `SELECT (
  current_database() = '${database}' AND NOT pg_is_in_recovery()
  AND session_user::text = $1 AND current_user = session_user
  AND current_setting('transaction_read_only') = 'off'
  AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
  AND EXISTS (SELECT 1 FROM pg_roles r JOIN pg_database d ON d.datdba = r.oid
    WHERE d.datname = current_database() AND r.rolname = session_user AND (r.rolcreaterole OR r.rolsuper))
) AS ok`;

const readerSession = `SELECT (
  current_database() = '${database}' AND NOT pg_is_in_recovery()
  AND session_user = '${discoveryStagingReaderRole}' AND current_user = session_user
  AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
  AND has_database_privilege(session_user, current_database(), 'CONNECT')
  AND NOT has_database_privilege(session_user, current_database(), 'CREATE,TEMPORARY')
  AND has_schema_privilege(session_user, 'public', 'USAGE')
  AND NOT has_schema_privilege(session_user, 'public', 'CREATE')
  AND NOT has_table_privilege(session_user, 'public.discovery_search_items', 'SELECT')
) AS ok`;

const lockSql = "SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS ok";

function affirmative(result) {
  return result?.rows?.length === 1 && Object.keys(result.rows[0] ?? {}).length === 1 && result.rows[0]?.ok === true;
}

function matchesTarget(target, scope) {
  return (
    target?.environment === "staging" &&
    target.stateKey === stateKey &&
    target.clusterId === scope.approvedClusterId &&
    target.database === database &&
    target.connectionMode === "direct" &&
    target.transport === "verified-managed" &&
    target.scopeRevision === scope.scopeRevision
  );
}

function sameSharedAcl(before, after) {
  const shared = (observation) =>
    Object.entries(observation?.baseline ?? {})
      .filter(([name]) => !name.startsWith("reader_"))
      .sort();
  const left = shared(before);
  return left.length > 0 && JSON.stringify(left) === JSON.stringify(shared(after));
}

function receipt(outcome, reason) {
  return { outcome, reason };
}

function targetAclRefusal(observation) {
  if (observation?.baseline?.reader_present === true) return "reader-already-exists";
  if (observation?.outcome !== "blocked") return "acl-refused";
  if (observation.baseline?.public_database_create === true) return "target-public-create";
  if (observation.baseline?.public_database_temporary === true) return "target-public-temp";
  return "acl-refused";
}

/**
 * No credential source or dispatcher. createReaderRole must issue only the named CREATE ROLE on the
 * supplied, already-locked owner session, not create a provider user in a separate transaction.
 * All ports are supplied by the same trusted, staging-only adapter. No raw credential crosses this boundary.
 */
export async function provisionDiscoveryStagingReader(
  input,
  { openOwner, readAcl, createReaderRole, revalidateScope, openReader, openReaderSibling },
) {
  const { approvedClusterId, scopeRevision, credentialRevision } = input ?? {};
  if (
    typeof approvedClusterId !== "string" ||
    !clusterId.test(approvedClusterId) ||
    typeof scopeRevision !== "string" ||
    !digest.test(scopeRevision) ||
    typeof credentialRevision !== "string" ||
    !credentialName.test(credentialRevision)
  )
    return receipt("refused", "input-refused");
  const scope = Object.freeze({ approvedClusterId, scopeRevision, credentialRevision });

  let client;
  let transaction = false;
  let advancingCommit = false;
  let committed = false;
  let reason = "owner-connection-refused";
  let closed = true;
  let rollback = true;
  try {
    const opened = await openOwner(scope);
    client = opened?.client;
    reason = "target-refused";
    const owner = opened?.target?.principal;
    if (!client || !matchesTarget(opened.target, scope) || typeof owner !== "string" || !owner) throw new Error();

    reason = "transaction-refused";
    if ((await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE"))?.command !== "BEGIN") throw new Error();
    transaction = true;
    await client.query("SET LOCAL search_path = pg_catalog, pg_temp");
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '3s'");
    reason = "busy";
    if (!affirmative(await client.query(lockSql, [lifecycleLock]))) throw new Error();
    reason = "owner-session-refused";
    if (!affirmative(await client.query(adminSession, [owner]))) throw new Error();
    reason = "scope-changed";
    if ((await revalidateScope()) !== scope.scopeRevision) throw new Error();

    reason = "acl-refused";
    const before = await readAcl(client);
    if (before?.outcome !== "clean_absent_reader" || before.baseline?.reader_present !== false) {
      reason = targetAclRefusal(before);
      throw new Error();
    }

    // Sibling admission through PUBLIC CONNECT is accepted (runbook "Staging isolation boundary");
    // what the reader may do there is proved as the reader after COMMIT.
    reason = "sibling-acl-unknown";
    const sibling = await readDiscoveryStagingReaderSiblingAcl(client);
    if (!["public-connect-present", "no-public-connect"].includes(sibling.outcome)) throw new Error();
    reason = "sibling-public-create";
    if (sibling.counts.publicConnectAndCreate !== 0) throw new Error();

    reason = "role-create-refused";
    await createReaderRole(client, discoveryStagingReaderRole, scope.credentialRevision);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${discoveryStagingReaderRole}`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${discoveryStagingReaderRole}`);

    reason = "scope-changed";
    if ((await revalidateScope()) !== scope.scopeRevision) throw new Error();
    reason = "reader-acl-refused";
    const after = await readAcl(client);
    if (
      after?.outcome !== "compliant_existing_reader" ||
      after.baseline?.reader_present !== true ||
      !sameSharedAcl(before, after)
    )
      throw new Error();
    reason = "reader-boundary-refused";
    await requireRestrictedDiscoverySuggestionReader(client);

    reason = "commit-unconfirmed";
    advancingCommit = true;
    committed = (await client.query("COMMIT"))?.command === "COMMIT";
  } catch {
    // Return only the fixed phase, never the SQL, connection, credential or driver details.
  } finally {
    if (transaction && !advancingCommit) {
      try {
        rollback = (await client.query("ROLLBACK"))?.command === "ROLLBACK";
      } catch {
        rollback = false;
      }
    }
    try {
      await client?.end();
    } catch {
      closed = false;
    }
  }
  if (!rollback) return receipt("uncertain", "rollback-unconfirmed");
  if (advancingCommit && !committed) return receipt("uncertain", reason);
  if (!closed) return receipt(committed ? "committed-unverified" : "uncertain", "owner-close-unconfirmed");
  if (!committed) return receipt("refused", reason);

  let reader;
  let verified = false;
  reason = "reader-login-unconfirmed";
  try {
    const opened = await openReader(scope);
    reader = opened?.client;
    if (
      !reader ||
      !matchesTarget(opened.target, scope) ||
      opened.target.credentialRevision !== scope.credentialRevision ||
      !affirmative(await reader.query(readerSession))
    )
      throw new Error();
    // Before any view exists: every sibling the reader is admitted to must give it nothing
    // beyond the accepted residuals. One the check cannot inspect is a refusal.
    reason = "reader-sibling-privilege-refused";
    const siblings = await readDiscoverySuggestionReaderSiblings(reader);
    if (!siblings) throw new Error();
    for (const name of siblings) {
      let session;
      try {
        const admitted = await openReaderSibling(scope, name);
        session = admitted?.client;
        if (
          !session ||
          !matchesTarget({ ...admitted.target, database }, scope) ||
          admitted.target.database !== name ||
          admitted.target.credentialRevision !== scope.credentialRevision
        )
          throw new Error();
        await requireDiscoverySuggestionReaderSiblingBoundary(session, name);
      } finally {
        await session?.end();
      }
    }
    verified = true;
  } catch {
    // COMMIT was acknowledged. A failed check does not permit another provisioning attempt.
  } finally {
    try {
      await reader?.end();
    } catch {
      verified = false;
    }
  }
  return verified ? receipt("provisioned", null) : receipt("committed-unverified", reason);
}
