// pg-pool's two, which carry no code: no pooled client came free, or a new one did not connect.
const CONNECT_TIMEOUTS: ReadonlySet<string> = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
]);

/** Whether no database connection was had in time. */
export function isConnectTimeout(error: Error): boolean {
  return CONNECT_TIMEOUTS.has(error.message);
}

/** The SQLSTATE or Node system error name an error carries. */
export function databaseFailureCode(error: Error): string | undefined {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^(?:[0-9A-Z]{5}|E[A-Z]{2,20})$/u.test(code) ? code : undefined;
}
