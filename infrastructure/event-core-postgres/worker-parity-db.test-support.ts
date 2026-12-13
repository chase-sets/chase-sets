const databaseName = "worker_control_plane_parity";
const identityPrefix = "worker-rust-parity:";
const identitySql = `SELECT datname AS database_name, pg_catalog.shobj_description(oid, 'pg_database') AS identity
  FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`;

export function disposableWorkerParityUrl(source: string | undefined): string {
  const url = URL.parse(source ?? "");
  if (
    !url ||
    (url.protocol !== "postgresql:" && url.protocol !== "postgres:") ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !url.username ||
    url.pathname !== `/${databaseName}` ||
    url.search ||
    url.hash
  ) {
    throw new Error("Worker parity requires the dedicated loopback worker_control_plane_parity database.");
  }
  return url.href;
}

// The disposable launcher sets the new database's COMMENT to worker-rust-parity:
// followed by a fresh, random 64-hex token, before passing that token to the
// fixture. The fixture must not be able to mark its own target.
export function disposableWorkerParityToken(source: string | undefined): string {
  if (typeof source !== "string" || !/^[0-9a-f]{64}$/.test(source)) {
    throw new Error("Worker parity requires a disposable database token.");
  }
  return source;
}

export async function assertDisposableWorkerParityDatabase(
  client: { query: (sql: string) => Promise<{ rows: readonly Record<string, unknown>[] }> },
  token: string,
): Promise<void> {
  const { rows } = await client.query(identitySql);
  if (rows.length !== 1 || rows[0]?.database_name !== databaseName || rows[0]?.identity !== identityPrefix + token) {
    throw new Error("Worker parity refused an unbound database.");
  }
}
