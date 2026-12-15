import type { PgQueryResult, PgTransactionalPool } from "@chase-sets/event-core-postgres";

export type StatementInterceptor = <Row>(
  sql: string,
  values: readonly unknown[] | undefined,
  next: () => Promise<PgQueryResult<Row>>,
) => Promise<PgQueryResult<Row>>;

/**
 * Passes every statement through `intercept`, whether it runs on the pool or on a connected client. A round runs its
 * writes and most reads as fenced transactions on a connected client, so a pool that intercepts only `query` would
 * miss them.
 */
export function interceptedPool(pool: PgTransactionalPool, intercept: StatementInterceptor): PgTransactionalPool {
  return {
    query: (<Row>(sql: string, values?: readonly unknown[]) =>
      intercept<Row>(sql, values, () => pool.query<Row>(sql, values))) as PgTransactionalPool["query"],
    connect: async () => {
      const client = await pool.connect();
      return {
        release: (error?: unknown) => client.release(error),
        query: (<Row>(sql: string, values?: readonly unknown[]) =>
          intercept<Row>(sql, values, () => client.query<Row>(sql, values))) as PgTransactionalPool["query"],
      };
    },
  };
}
