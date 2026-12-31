import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { discoveryStagingReaderRole } from "./discovery-staging-reader-provision.mjs";
import { managedPostgresCaItemPath, managedPostgresCaMountPath } from "./render-platform-helm-values.mjs";
import { managedPostgresDirectConnectionUrl } from "./terraform-state-database-urls.mjs";

const database = "chase_sets_staging_discovery";
const namespace = "chase-sets-platform";
const secretKey = "DISCOVERY_SUGGESTION_DATABASE_URL";
const credentialName = /^discovery-suggestion-reader-[a-f0-9]{16}$/u;
const siblingDatabase = /^[a-z_][a-z0-9_]{0,62}$/u;
const managedHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+db\.ondigitalocean\.com$/u;
const scramIterations = 4096;

// The server receives this verifier, never the password, so no statement log or error message can show it.
export function scramSha256Verifier(password, salt = randomBytes(16)) {
  const salted = pbkdf2Sync(password, salt, scramIterations, 32, "sha256");
  const storedKey = createHash("sha256").update(createHmac("sha256", salted).update("Client Key").digest()).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${scramIterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

// The protected caller supplies verified staging bindings, a create-only Secret port
// that compares the stored material without returning it, and a TLS connector that
// closes its client if opening fails. Neither port retries.
export function createDiscoveryStagingReaderCredentialPorts(
  { scope, target, runnerCaPath },
  { createImmutableSecret, connectReader },
) {
  const { approvedClusterId, scopeRevision, credentialRevision } = scope ?? {};
  const { host, port } = target ?? {};
  if (
    !target ||
    target.environment !== "staging" ||
    target.stateKey !== "landing/staging.tfstate" ||
    target.database !== database ||
    target.connectionMode !== "direct" ||
    target.transport !== "verified-managed" ||
    typeof approvedClusterId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(approvedClusterId) ||
    target.clusterId !== approvedClusterId ||
    typeof scopeRevision !== "string" ||
    !/^[a-f0-9]{64}$/u.test(scopeRevision) ||
    target.scopeRevision !== scopeRevision ||
    typeof credentialRevision !== "string" ||
    !credentialName.test(credentialRevision) ||
    typeof host !== "string" ||
    host.length > 253 ||
    !managedHost.test(host) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof runnerCaPath !== "string" ||
    !runnerCaPath
  ) {
    throw new Error("discovery-reader-credential-binding-refused");
  }

  const readerTarget = Object.freeze({
    environment: "staging",
    stateKey: "landing/staging.tfstate",
    clusterId: approvedClusterId,
    database,
    connectionMode: "direct",
    transport: "verified-managed",
    scopeRevision,
    credentialRevision,
  });
  let started = false;
  let sibling;
  let readerUrl;
  let siblingLogin;
  let secretReceipt;
  const bound = (observed) =>
    observed?.approvedClusterId === approvedClusterId &&
    observed.scopeRevision === scopeRevision &&
    observed.credentialRevision === credentialRevision;

  return {
    secretReceipt: () => secretReceipt,
    async createReaderRole(client, role, revision) {
      if (started || role !== discoveryStagingReaderRole || revision !== credentialRevision) {
        throw new Error("discovery-reader-credential-create-refused");
      }
      started = true;
      try {
        const password = randomBytes(32).toString("base64url");
        const connection = { host, port, username: discoveryStagingReaderRole, password, database };
        const podCaPath = posix.join(managedPostgresCaMountPath, managedPostgresCaItemPath);
        const published = await createImmutableSecret({
          apiVersion: "v1",
          kind: "Secret",
          metadata: { namespace, name: credentialRevision },
          type: "Opaque",
          immutable: true,
          stringData: { [secretKey]: managedPostgresDirectConnectionUrl(connection, podCaPath) },
        });
        if (
          published?.namespace !== namespace ||
          published.name !== credentialRevision ||
          published.immutable !== true ||
          published.matchesRequest !== true ||
          typeof published.uid !== "string" ||
          !published.uid ||
          typeof published.resourceVersion !== "string" ||
          !published.resourceVersion
        )
          throw new Error();
        secretReceipt = Object.freeze({
          name: credentialRevision,
          uid: published.uid,
          resourceVersion: published.resourceVersion,
        });
        const result = await client.query(
          `CREATE ROLE ${discoveryStagingReaderRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${scramSha256Verifier(password)}'`,
        );
        if (result?.command !== "CREATE") throw new Error();
        readerUrl = managedPostgresDirectConnectionUrl(connection, runnerCaPath);
        siblingLogin = connection;
      } catch {
        // An immutable Secret may exist even when its creation or the role transaction is unconfirmed.
        throw new Error("discovery-reader-credential-create-unconfirmed");
      }
    },
    async openReader(observed) {
      if (!readerUrl || !bound(observed)) {
        throw new Error("discovery-reader-credential-login-refused");
      }
      const url = readerUrl;
      readerUrl = undefined;
      try {
        const client = await connectReader(url);
        const login = siblingLogin;
        let open = true;
        // Sibling sessions for the boundary check exist only while this Discovery session is open.
        sibling = async (name) => {
          if (!open) throw new Error();
          return connectReader(managedPostgresDirectConnectionUrl({ ...login, database: name }, runnerCaPath));
        };
        return {
          client: {
            query: (...args) => client.query(...args),
            async end() {
              open = false;
              sibling = undefined;
              await client.end();
            },
          },
          target: readerTarget,
        };
      } catch {
        throw new Error("discovery-reader-credential-login-unconfirmed");
      } finally {
        siblingLogin = undefined;
      }
    },
    async openReaderSibling(observed, name) {
      if (
        !sibling ||
        !bound(observed) ||
        typeof name !== "string" ||
        !siblingDatabase.test(name) ||
        name === database
      ) {
        throw new Error("discovery-reader-credential-sibling-refused");
      }
      try {
        return { client: await sibling(name), target: Object.freeze({ ...readerTarget, database: name }) };
      } catch {
        throw new Error("discovery-reader-credential-sibling-unconfirmed");
      }
    },
  };
}
