import pg from "pg";
import process from "node:process";

import { postgresClientConfig } from "./lib/postgres-connection.mjs";

const { Client } = pg;
const DEFAULT_DATABASE_URL_ENV = "BOOTSTRAP_DATABASE_URL_SETTLEMENT";
const PROBE_SQL = `
  SELECT
    pg_is_in_recovery() AS in_recovery,
    current_setting('default_transaction_read_only') AS default_transaction_read_only,
    current_setting('transaction_read_only') AS transaction_read_only,
    has_database_privilege(current_database(), 'CREATE') AS database_create,
    has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create
`;

function errorCodes(error) {
  const codes = new Set();
  for (let current = error; current && codes.size < 12; current = current.cause) {
    if (typeof current.code === "string") codes.add(current.code);
  }
  return codes;
}

function failureReason(error) {
  const codes = errorCodes(error);
  if (codes.has("25006")) return "read-only-transaction";
  if (codes.has("57P03")) return "database-not-ready";
  if (codes.has("28P01") || codes.has("28000")) return "database-authentication";
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].some((code) => codes.has(code))) {
    return "database-unreachable";
  }
  if (codes.has("ENOENT")) {
    return "database-tls-ca-unavailable";
  }
  if (codes.has("ERR_TLS_CERT_ALTNAME_INVALID")) {
    return "database-tls-hostname";
  }
  if (codes.has("SELF_SIGNED_CERT_IN_CHAIN") || codes.has("UNABLE_TO_VERIFY_LEAF_SIGNATURE")) {
    return "database-tls-untrusted";
  }
  return "database-probe-failed";
}

export function classifyWritableProbe(row) {
  if (!row || row.in_recovery === true) return "database-recovery";
  if (row.default_transaction_read_only !== "off" || row.transaction_read_only !== "off") {
    return "read-only-transaction";
  }
  if (row.database_create !== true || row.schema_create !== true) return "database-create-privilege";
  return "ok";
}

export async function assertPostgresWritable({
  databaseUrl = process.env[DEFAULT_DATABASE_URL_ENV],
  ClientCtor = Client,
  env = process.env,
  query = PROBE_SQL,
  read = undefined,
} = {}) {
  if (!databaseUrl) throw new Error("database-url-missing");
  let client;
  try {
    const connection = new URL(databaseUrl);
    if (env.PGSSLROOTCERT) connection.searchParams.set("sslrootcert", env.PGSSLROOTCERT);
    client = new ClientCtor({
      ...postgresClientConfig(connection.toString(), env, read),
      connectionTimeoutMillis: 10_000,
    });
    await client.connect();
    const result = await client.query(query);
    const reason = classifyWritableProbe(result.rows?.[0]);
    if (reason !== "ok") throw new Error(reason);
  } catch (error) {
    if (error?.message && /^[a-z0-9-]+$/.test(error.message)) throw error;
    throw new Error(failureReason(error));
  } finally {
    await client?.end().catch(() => undefined);
  }
}

export function safeFailureMessage(reason) {
  return `Staging PostgreSQL writability is not verified (reason=${reason}); refusing application deployment.`;
}

if (process.argv[1]?.endsWith("postgres-writable-preflight.mjs")) {
  assertPostgresWritable().then(
    () => console.log("Staging PostgreSQL writability verified."),
    (error) => {
      const reason = /^[a-z0-9-]+$/.test(error?.message ?? "") ? error.message : "database-probe-failed";
      console.error(safeFailureMessage(reason));
      process.exitCode = 1;
    },
  );
}
