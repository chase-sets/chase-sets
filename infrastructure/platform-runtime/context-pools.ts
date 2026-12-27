import { createPgPool, type PgPoolOptions, type PgTransactionalPool } from "@chase-sets/event-core-postgres";

export type ContextPoolConfig<TContextName extends string> = Readonly<{
  sharedDatabaseUrl: string | null;
  controlDatabaseUrl?: string | null;
  workSignalDatabaseUrl?: string | null;
  contextDatabaseUrls: Readonly<Partial<Record<TContextName, string>>>;
  contextWaiterDatabaseUrls?: Readonly<Partial<Record<TContextName, string>>>;
  pool?: PgPoolOptions;
}>;

export type ContextPools<TContextName extends string> = Readonly<Record<TContextName, PgTransactionalPool>> &
  Readonly<{
    control: PgTransactionalPool;
    /** For LISTEN sessions only; work-signal queries belong on `control`. */
    workSignal: PgTransactionalPool;
    /** For LISTEN sessions only; a context's queries belong on its own pool. */
    contextWaiters: Readonly<Record<TContextName, PgTransactionalPool>>;
  }>;

export type ContextPoolRegistry<
  TContextName extends string,
  TConfig extends ContextPoolConfig<TContextName> = ContextPoolConfig<TContextName>,
> = Readonly<{
  contextNames: readonly TContextName[];
  getContextDatabaseEnvName: (contextName: TContextName) => string;
  defaultPool?: PgPoolOptions;
  /**
   * How many LISTEN sessions the process can hold on `workSignal` and on each context's waiter
   * pool. A pool on a URL that only listeners use gets that many connections, or fewer if the
   * configured `max` is lower; listeners sharing such a URL add up. A listener URL that is also a
   * query URL shares the query pool, which keeps its own size, and so does a listener with no cap.
   */
  listenerPoolMax?: Readonly<{
    workSignal?: number;
    contextWaiters?: Readonly<Partial<Record<TContextName, number>>>;
  }>;
  resolveControlDatabaseUrl?: (input: {
    config: TConfig;
    contextNames: readonly TContextName[];
    resolveContextDatabaseUrl: (contextName: TContextName) => string;
  }) => string;
}>;

export function createContextPools<TContextName extends string, TConfig extends ContextPoolConfig<TContextName>>(
  contextRegistry: ContextPoolRegistry<TContextName, TConfig>,
  config: TConfig,
): ContextPools<TContextName> {
  const poolsByDatabaseUrl = new Map<string, PgTransactionalPool>();
  const poolOptions = mergePoolOptions(contextRegistry.defaultPool, config.pool);
  const resolvePool = (databaseUrl: string, options = poolOptions) => {
    const existingPool = poolsByDatabaseUrl.get(databaseUrl);

    if (existingPool) {
      return existingPool;
    }

    const pool = createPgPool(databaseUrl, options);
    poolsByDatabaseUrl.set(databaseUrl, pool);
    return pool;
  };
  const resolveContextDatabaseUrl = (contextName: TContextName) => {
    const contextDatabaseUrl = config.contextDatabaseUrls[contextName];

    if (contextDatabaseUrl) {
      return contextDatabaseUrl;
    }

    if (config.sharedDatabaseUrl) {
      return config.sharedDatabaseUrl;
    }

    throw new Error(
      `Missing database URL for context '${contextName}'. Set ${contextRegistry.getContextDatabaseEnvName(
        contextName,
      )} or DATABASE_URL.`,
    );
  };
  const contextPools = Object.fromEntries(
    contextRegistry.contextNames.map((contextName) => [
      contextName,
      resolvePool(resolveContextDatabaseUrl(contextName)),
    ]),
  ) as Readonly<Record<TContextName, PgTransactionalPool>>;
  const controlDatabaseUrl = resolveControlDatabaseUrl(contextRegistry, config, resolveContextDatabaseUrl);
  const controlPool = resolvePool(controlDatabaseUrl);

  // Every query pool exists by now, so a listener URL that is also a query URL finds its pool here.
  const workSignalDatabaseUrl = config.workSignalDatabaseUrl ?? controlDatabaseUrl;
  const waiterDatabaseUrl = (contextName: TContextName) =>
    config.contextWaiterDatabaseUrls?.[contextName] ?? resolveContextDatabaseUrl(contextName);
  const listenersByDatabaseUrl = new Map<string, number>();
  const countListeners = (databaseUrl: string, max = Infinity) =>
    listenersByDatabaseUrl.set(databaseUrl, (listenersByDatabaseUrl.get(databaseUrl) ?? 0) + max);
  countListeners(workSignalDatabaseUrl, contextRegistry.listenerPoolMax?.workSignal);
  for (const contextName of contextRegistry.contextNames) {
    countListeners(waiterDatabaseUrl(contextName), contextRegistry.listenerPoolMax?.contextWaiters?.[contextName]);
  }
  const resolveListenerPool = (databaseUrl: string) => {
    const max = Math.min(listenersByDatabaseUrl.get(databaseUrl) ?? Infinity, poolOptions.max ?? Infinity);
    return resolvePool(databaseUrl, Number.isFinite(max) ? { ...poolOptions, max } : poolOptions);
  };
  const contextWaiters = Object.fromEntries(
    contextRegistry.contextNames.map((contextName) => [
      contextName,
      resolveListenerPool(waiterDatabaseUrl(contextName)),
    ]),
  ) as Readonly<Record<TContextName, PgTransactionalPool>>;

  return {
    ...contextPools,
    control: controlPool,
    workSignal: resolveListenerPool(workSignalDatabaseUrl),
    contextWaiters,
  };
}

function mergePoolOptions(defaults: PgPoolOptions | undefined, overrides: PgPoolOptions | undefined): PgPoolOptions {
  const definedOverrides = Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined),
  ) as PgPoolOptions;

  return {
    ...defaults,
    ...definedOverrides,
  };
}

/** Ends every distinct pool, and only once all have settled throws what any of them failed with. */
export async function closeContextPools(pools: Readonly<Record<string, unknown>>): Promise<void> {
  const contextWaiters =
    "contextWaiters" in pools
      ? Object.values(pools.contextWaiters as Readonly<Record<string, PgTransactionalPool>>)
      : [];
  const uniquePools = [...new Set([...Object.values(pools), ...contextWaiters])].filter(isPgTransactionalPool);
  const results = await Promise.allSettled(
    uniquePools.map(async (pool) => (pool as PgTransactionalPool & { end: () => Promise<void> }).end()),
  );
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    // The structured log keeps only an error's name and message, so the message carries each failure.
    const messages = failures.map((failure) => (failure instanceof Error ? failure.message : String(failure)));
    throw new AggregateError(failures, `${failures.length} database pools failed to close: ${messages.join("; ")}`);
  }
}

function isPgTransactionalPool(value: unknown): value is PgTransactionalPool {
  return Boolean(value && typeof value === "object" && "query" in value && "connect" in value);
}

function resolveControlDatabaseUrl<TContextName extends string, TConfig extends ContextPoolConfig<TContextName>>(
  contextRegistry: ContextPoolRegistry<TContextName, TConfig>,
  config: TConfig,
  resolveContextDatabaseUrl: (contextName: TContextName) => string,
): string {
  if (contextRegistry.resolveControlDatabaseUrl) {
    return contextRegistry.resolveControlDatabaseUrl({
      config,
      contextNames: contextRegistry.contextNames,
      resolveContextDatabaseUrl,
    });
  }

  if (config.controlDatabaseUrl) {
    return config.controlDatabaseUrl;
  }

  throw new Error(
    "Missing database URL for platform control-plane. Set PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL.",
  );
}
