import { createConnection, createServer, type Socket } from "node:net";
import { createPgPool, type PgQueryResult, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestSnapshots,
  createMultiContextTestPools,
  createTestDatabaseSetSnapshot,
  createTestDatabaseSnapshot,
  dropGeneratedTestDatabases,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";
import { createOwnedDatabaseUrl } from "./provisioning";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const platformApiContextNames = [
  "auth",
  "authenticity",
  "catalog",
  "channels",
  "checkout",
  "collections",
  "commercial-terms",
  "customer-feedback",
  "discovery",
  "fulfillment",
  "identity",
  "inventory",
  "marketplace",
  "notifications",
  "ordering",
  "payments",
  "platform-operations",
  "pricing",
  "public-presence",
  "settlement",
] as const;

const resetSql = "DROP OWNED BY CURRENT_USER CASCADE; GRANT ALL PRIVILEGES ON SCHEMA public TO CURRENT_USER;";
const coldAcquisitionConcurrency = 4;
const platformApiConnectionTimeoutMs = 5_000;

type PoolDiagnostics = Readonly<{
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}>;

type CloseableObservedPool = PgTransactionalPool &
  PoolDiagnostics &
  Readonly<{
    end: () => Promise<void>;
    resetQueries: readonly string[];
    successfulResetQueries: readonly string[];
  }>;

type ColdAcquisitionProxy = Readonly<{
  peakSimultaneousAcquisitions: () => number;
  proxyUrl: (databaseUrl: string) => string;
  close: () => Promise<void>;
}>;

describeDb("multi-context schema reset cold acquisition concurrency", () => {
  let coldProxy: ColdAcquisitionProxy;
  let pools: Readonly<Record<(typeof platformApiContextNames)[number], CloseableObservedPool>>;

  beforeAll(async () => {
    const databaseUrls = Object.fromEntries(
      platformApiContextNames.map((contextName) => {
        const databaseName = `schema_reset_cold_${contextName.replaceAll("-", "_")}`;
        return [contextName, createOwnedDatabaseUrl(adminDatabaseUrl!, databaseName, databaseName)];
      }),
    ) as Readonly<Record<(typeof platformApiContextNames)[number], string>>;
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    const provisioningPool = createPgPool(adminDatabaseUrl!) as PgTransactionalPool &
      Readonly<{ end: () => Promise<void> }>;
    try {
      await provisioningPool.query("CHECKPOINT");
    } finally {
      await provisioningPool.end();
    }
    coldProxy = await createColdAcquisitionProxy(adminDatabaseUrl!, coldAcquisitionConcurrency);
    pools = Object.fromEntries(
      platformApiContextNames.map((contextName) => {
        const pool = createPgPool(coldProxy.proxyUrl(databaseUrls[contextName]), {
          connectionTimeoutMillis: platformApiConnectionTimeoutMs,
        }) as PgTransactionalPool & PoolDiagnostics & Readonly<{ end: () => Promise<void> }>;
        return [contextName, observeResetQueries(pool)];
      }),
    ) as Readonly<Record<(typeof platformApiContextNames)[number], CloseableObservedPool>>;
  });

  afterAll(async () => {
    try {
      if (pools) {
        await closeMultiContextTestPools(pools);
        const closure = Object.fromEntries(
          Object.entries(pools).map(([contextName, pool]) => [
            contextName,
            { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
          ]),
        );
        console.info(`[schema-reset-cold-fanout] closure=${JSON.stringify(closure)}`);
        expect(Object.values(closure)).toEqual(platformApiContextNames.map(() => ({ total: 0, idle: 0, waiting: 0 })));
      }
    } finally {
      if (coldProxy) {
        await coldProxy.close();
      }
    }
  });

  it("resets all 20 genuinely cold pools within the acquisition bound and includes a 21st remainder", async () => {
    expect(platformApiContextNames).toHaveLength(20);
    expect(
      Object.values(pools).map((pool) => ({
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      })),
    ).toEqual(platformApiContextNames.map(() => ({ total: 0, idle: 0, waiting: 0 })));

    const twentiethResetQueries: string[] = [];
    const twentiethPool = {
      async query<Row = Record<string, unknown>>(sql: string): Promise<PgQueryResult<Row>> {
        twentiethResetQueries.push(sql);
        return { rows: [] };
      },
    };

    const firstPool = pools[platformApiContextNames[0]];
    try {
      await resetMultiContextTestSchemas({
        ...pools,
        twentieth: twentiethPool,
        duplicateOfFirst: firstPool,
      });
    } catch (error) {
      console.info(
        `[schema-reset-cold-fanout] failure=${JSON.stringify({
          message: error instanceof Error ? error.message : String(error),
          peakSimultaneousAcquisitions: coldProxy.peakSimultaneousAcquisitions(),
          attemptedRealResets: Object.values(pools).filter((pool) => pool.resetQueries.length === 1).length,
          successfulRealResets: Object.values(pools).filter((pool) => pool.successfulResetQueries.length === 1).length,
          twentiethResets: twentiethResetQueries.length,
        })}`,
      );
      throw error;
    }

    const resetCounts = Object.fromEntries(
      Object.entries(pools).map(([contextName, pool]) => [contextName, pool.resetQueries.length]),
    );
    console.info(
      `[schema-reset-cold-fanout] success=${JSON.stringify({
        peakSimultaneousAcquisitions: coldProxy.peakSimultaneousAcquisitions(),
        resetCounts,
        twentiethResets: twentiethResetQueries.length,
      })}`,
    );

    expect(coldProxy.peakSimultaneousAcquisitions()).toBeGreaterThan(1);
    expect(coldProxy.peakSimultaneousAcquisitions()).toBeLessThanOrEqual(coldAcquisitionConcurrency);
    expect(Object.values(resetCounts)).toEqual(platformApiContextNames.map(() => 1));
    expect(Object.values(pools).flatMap((pool) => pool.successfulResetQueries)).toEqual(
      platformApiContextNames.map(() => resetSql),
    );
    expect(twentiethResetQueries).toEqual([resetSql]);
  });
});

describeDb("databases a test file created", () => {
  it("drops those with a generated name, and leaves one that is in use or was named by its test", async () => {
    const generated = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["finished", "in-use"], "drop_generated");
    const named = createOwnedDatabaseUrl(adminDatabaseUrl!, "drop_generated_named", "drop_generated_named");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, { ...generated, named });
    const nameOf = (url: string) => new URL(url).pathname.slice(1);
    const urls = [generated.finished, generated["in-use"], named];
    const admin = createPgPool(adminDatabaseUrl!);
    const user = createPgPool(generated["in-use"]);
    const remaining = async () =>
      (
        await admin.query<{ name: string }>(
          "SELECT datname AS name FROM pg_database WHERE datname = ANY($1::text[]) UNION ALL SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])",
          [urls.map(nameOf)],
        )
      ).rows.map(({ name }) => name);
    try {
      await user.query("SELECT 1");
      expect(await remaining()).toHaveLength(6);
      await dropGeneratedTestDatabases();
      const kept = [nameOf(generated["in-use"]), nameOf(named)];
      expect((await remaining()).sort()).toEqual([...kept, ...kept].sort());
    } finally {
      await closeMultiContextTestPools({ user });
      for (const url of urls) {
        await admin.query(`DROP DATABASE IF EXISTS "${nameOf(url)}"`);
        await admin.query(`DROP ROLE IF EXISTS "${nameOf(url)}"`);
      }
      await closeMultiContextTestPools({ admin });
    }
  });
});

describeDb("test database snapshot", () => {
  it.each([
    { copy: true, preparations: 1 },
    { copy: false, preparations: 2 },
  ])("restores everything the previous test changed (copy: $copy)", async ({ copy, preparations }) => {
    let prepared = 0;
    const snapshot = await createTestDatabaseSnapshot(
      adminDatabaseUrl!,
      "catalog",
      "snapshot_restore",
      async (pool) => {
        prepared += 1;
        await pool.query(`
        CREATE TABLE kept (id serial PRIMARY KEY, name text NOT NULL UNIQUE);
        CREATE UNLOGGED TABLE kept_unlogged (name text);
        CREATE FUNCTION answer() RETURNS int LANGUAGE sql AS 'SELECT 1';
        INSERT INTO kept (name) VALUES ('seeded');
        INSERT INTO kept_unlogged VALUES ('seeded');
      `);
      },
      { copy },
    );
    const read = async (pool: PgTransactionalPool) =>
      (
        await pool.query(`
          SELECT current_database() AS database, current_user::text AS role, answer() AS answer,
            (SELECT array_agg(id || ':' || name ORDER BY id) FROM kept) AS kept,
            (SELECT array_agg(name) FROM kept_unlogged) AS kept_unlogged,
            (SELECT array_agg(tablename::text ORDER BY tablename)
              FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user) AS owned_tables
        `)
      ).rows[0];

    try {
      const first = await snapshot.restore();
      const before = await read(first);
      expect(before).toMatchObject({
        database: new URL(snapshot.databaseUrl).pathname.slice(1),
        answer: 1,
        kept: ["1:seeded"],
        kept_unlogged: ["seeded"],
        owned_tables: ["kept", "kept_unlogged"],
      });
      await first.query(`
        INSERT INTO kept (name) VALUES ('from the first test');
        ALTER TABLE kept DROP CONSTRAINT kept_name_key;
        DROP TABLE kept_unlogged;
        CREATE TABLE added (id int);
        CREATE OR REPLACE FUNCTION answer() RETURNS int LANGUAGE sql AS 'SELECT 2';
      `);

      const second = await snapshot.restore();
      expect(await read(second)).toEqual(before);
      const inserted = await second.query("INSERT INTO kept (name) VALUES ('next') RETURNING id");
      expect(inserted.rows).toEqual([{ id: 2 }]);
      await expect(second.query("INSERT INTO kept (name) VALUES ('seeded')")).rejects.toMatchObject({ code: "23505" });
      expect(prepared).toBe(preparations);
    } finally {
      await snapshot.close();
    }
  });

  it("drops the snapshot and its copy on close", async () => {
    const snapshot = await createTestDatabaseSnapshot(
      adminDatabaseUrl!,
      "catalog",
      "snapshot_close",
      (pool) => pool.query("CREATE TABLE kept (id int)"),
      { copy: true },
    );
    const copyName = new URL(snapshot.databaseUrl).pathname.slice(1);
    const snapshotName = new URL(snapshot.databaseUrl).username;
    await snapshot.restore();
    await snapshot.close();

    const admin = createPgPool(adminDatabaseUrl!);
    try {
      const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1)", [
        [copyName, snapshotName],
      ]);
      expect(rows).toEqual([]);
    } finally {
      await closeMultiContextTestPools({ admin });
    }
  });

  it("drops the snapshot when preparing it fails", async () => {
    let snapshotName: string | undefined;
    await expect(
      createTestDatabaseSnapshot(
        adminDatabaseUrl!,
        "catalog",
        "snapshot_failed",
        async (pool) => {
          snapshotName = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name;
          // Closing the pool again then fails too, and must not hide the error below.
          await closeMultiContextTestPools({ pool });
          throw new Error("seed failed");
        },
        { copy: true },
      ),
    ).rejects.toThrow("seed failed");
    expect(snapshotName).toContain("snapshot_failed");

    const admin = createPgPool(adminDatabaseUrl!);
    try {
      const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname = $1", [snapshotName]);
      expect(rows).toEqual([]);
    } finally {
      await closeMultiContextTestPools({ admin });
    }
  });

  it.each([{ copy: true }, { copy: false }])(
    "restores one database per context, each from its own preparation (copy: $copy)",
    async ({ copy }) => {
      const snapshots = await createMultiContextTestSnapshots(
        adminDatabaseUrl!,
        "snapshot_contexts",
        {
          channels: (pool) => pool.query("CREATE TABLE channels_only (id int)"),
          inventory: (pool) => pool.query("CREATE TABLE inventory_only (id int)"),
          auth: async () => {},
        },
        { copy },
      );
      const read = async (pool: PgTransactionalPool) =>
        (
          await pool.query(`
            SELECT current_database()::text AS database,
              ARRAY(SELECT tablename::text FROM pg_tables WHERE schemaname = 'public' ORDER BY 1) AS tables
          `)
        ).rows[0];
      const expected = {
        channels: { database: databaseName(snapshots.databaseUrls.channels), tables: ["channels_only"] },
        inventory: { database: databaseName(snapshots.databaseUrls.inventory), tables: ["inventory_only"] },
        auth: { database: databaseName(snapshots.databaseUrls.auth), tables: [] },
      };

      try {
        for (let test = 0; test < 2; test += 1) {
          const pools = await snapshots.restore();
          expect({
            channels: await read(pools.channels),
            inventory: await read(pools.inventory),
            auth: await read(pools.auth),
          }).toEqual(expected);
          await pools.channels.query("DROP TABLE channels_only");
          await pools.auth.query("CREATE TABLE left_behind (id int)");
        }
      } finally {
        await snapshots.close();
      }
    },
  );

  it("drops the databases already prepared when a later context fails", async () => {
    let preparedName: string | undefined;
    await expect(
      createMultiContextTestSnapshots(
        adminDatabaseUrl!,
        "snapshot_partial",
        {
          channels: async (pool) => {
            preparedName = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name;
          },
          inventory: async () => {
            throw new Error("inventory failed");
          },
        },
        { copy: true },
      ),
    ).rejects.toThrow("inventory failed");
    expect(preparedName).toContain("snapshot_partial_channels");

    const admin = createPgPool(adminDatabaseUrl!);
    try {
      const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${preparedName}%`]);
      expect(rows).toEqual([]);
    } finally {
      await closeMultiContextTestPools({ admin });
    }
  });

  it.each([
    { copy: true, preparations: 1 },
    { copy: false, preparations: 2 },
  ])("restores databases that were prepared together (copy: $copy)", async ({ copy, preparations }) => {
    let prepared = 0;
    const withPools = async <T>(
      databaseUrls: Readonly<Record<"channels" | "discovery", string>>,
      use: (pools: Readonly<Record<"channels" | "discovery", PgTransactionalPool>>) => Promise<T>,
    ) => {
      const pools = createMultiContextTestPools(databaseUrls);
      try {
        return await use(pools);
      } finally {
        await closeMultiContextTestPools(pools);
      }
    };
    const snapshot = await createTestDatabaseSetSnapshot(
      adminDatabaseUrl!,
      ["channels", "discovery"],
      "snapshot_set",
      (databaseUrls) =>
        withPools(databaseUrls, async (pools) => {
          prepared += 1;
          await pools.channels.query("CREATE TABLE sent (id serial PRIMARY KEY, name text)");
          const { rows } = await pools.channels.query("INSERT INTO sent (name) VALUES ('seeded') RETURNING name");
          await pools.discovery.query("CREATE UNLOGGED TABLE received (name text, embedding vector(2))");
          await pools.discovery.query("INSERT INTO received VALUES ($1, '[1,2]')", [rows[0]?.name]);
        }),
      { copy },
    );
    const read = (pools: Readonly<Record<"channels" | "discovery", PgTransactionalPool>>) =>
      Promise.all([
        pools.channels.query("SELECT current_database() AS database, id, name FROM sent"),
        pools.discovery.query("SELECT current_database() AS database, name, embedding::text FROM received"),
      ]).then((results) => results.map((result) => result.rows));
    const expected = [
      [{ database: databaseName(snapshot.databaseUrls.channels), id: 1, name: "seeded" }],
      [{ database: databaseName(snapshot.databaseUrls.discovery), name: "seeded", embedding: "[1,2]" }],
    ];

    try {
      for (let test = 0; test < 2; test += 1) {
        await snapshot.restore();
        await withPools(snapshot.databaseUrls, async (pools) => {
          expect(await read(pools)).toEqual(expected);
          await pools.channels.query("DROP TABLE sent; CREATE TABLE left_behind (id int)");
          await pools.discovery.query("DELETE FROM received");
        });
      }
      expect(prepared).toBe(preparations);
    } finally {
      await snapshot.close();
    }
    expect(await databasesNamedLike(databaseName(snapshot.databaseUrls.channels).replace(/_copy$/, ""))).toEqual([]);
  });

  it("drops databases prepared together when preparing them fails", async () => {
    let preparedName: string | undefined;
    await expect(
      createTestDatabaseSetSnapshot(
        adminDatabaseUrl!,
        ["channels", "inventory"],
        "snapshot_set_failed",
        async (databaseUrls) => {
          preparedName = databaseName(databaseUrls.inventory);
          expect(await databasesNamedLike(preparedName)).toEqual([preparedName]);
          throw new Error("boot failed");
        },
        { copy: true },
      ),
    ).rejects.toThrow("boot failed");
    expect(await databasesNamedLike(preparedName!)).toEqual([]);
  });
});

async function databasesNamedLike(prefix: string): Promise<readonly string[]> {
  const admin = createPgPool(adminDatabaseUrl!);
  try {
    const { rows } = await admin.query<{ name: string }>(
      "SELECT datname::text AS name FROM pg_database WHERE starts_with(datname::text, $1) ORDER BY 1",
      [prefix],
    );
    return rows.map((row) => row.name);
  } finally {
    await closeMultiContextTestPools({ admin });
  }
}

function databaseName(databaseUrl: string): string {
  return new URL(databaseUrl).pathname.slice(1);
}

function observeResetQueries(
  pool: PgTransactionalPool & PoolDiagnostics & Readonly<{ end: () => Promise<void> }>,
): CloseableObservedPool {
  const resetQueries: string[] = [];
  const successfulResetQueries: string[] = [];

  return {
    async query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
      resetQueries.push(sql);
      const result = await pool.query<Row>(sql, values);
      successfulResetQueries.push(sql);
      return result;
    },
    connect: () => pool.connect(),
    end: () => pool.end(),
    get totalCount() {
      return pool.totalCount;
    },
    get idleCount() {
      return pool.idleCount;
    },
    get waitingCount() {
      return pool.waitingCount;
    },
    resetQueries,
    successfulResetQueries,
  };
}

async function createColdAcquisitionProxy(
  targetDatabaseUrl: string,
  maxSimultaneousAcquisitions: number,
): Promise<ColdAcquisitionProxy> {
  const target = new URL(targetDatabaseUrl);
  const targetPort = Number(target.port || 5432);
  const sockets = new Set<Socket>();
  let establishing = 0;
  let peakEstablishing = 0;

  const server = createServer((clientSocket) => {
    clientSocket.setNoDelay(true);
    sockets.add(clientSocket);
    establishing += 1;
    peakEstablishing = Math.max(peakEstablishing, establishing);
    let establishmentSettled = false;
    let backendSocket: Socket | undefined;
    let backendMessages = Buffer.alloc(0);

    const settleEstablishment = () => {
      if (establishmentSettled) return;
      establishmentSettled = true;
      establishing -= 1;
    };

    clientSocket.on("error", () => undefined);
    clientSocket.on("close", () => {
      settleEstablishment();
      sockets.delete(clientSocket);
      backendSocket?.destroy();
    });

    if (establishing > maxSimultaneousAcquisitions) {
      // Leave an over-bound TCP connection unforwarded. The real pg-pool
      // acquisition timer owns the failure and emits its canonical signature.
      clientSocket.pause();
      return;
    }

    backendSocket = createConnection({
      host: target.hostname,
      port: targetPort,
    });
    backendSocket.setNoDelay(true);
    sockets.add(backendSocket);
    backendSocket.on("error", (error) => clientSocket.destroy(error));
    backendSocket.on("close", () => {
      settleEstablishment();
      sockets.delete(backendSocket!);
      clientSocket.destroy();
    });
    backendSocket.on("data", (chunk: Buffer) => {
      if (establishmentSettled) return;
      backendMessages = Buffer.concat([backendMessages, chunk]);

      while (backendMessages.length >= 5) {
        const messageLength = backendMessages.readUInt32BE(1);
        const packetLength = messageLength + 1;
        if (messageLength < 4 || backendMessages.length < packetLength) return;
        const messageType = backendMessages[0];
        backendMessages = backendMessages.subarray(packetLength);
        if (messageType === "Z".charCodeAt(0)) {
          settleEstablishment();
          return;
        }
      }
    });
    clientSocket.pipe(backendSocket);
    backendSocket.pipe(clientSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Cold acquisition proxy did not bind a TCP port.");
  }

  return {
    peakSimultaneousAcquisitions: () => peakEstablishing,
    proxyUrl(databaseUrl: string) {
      const url = new URL(databaseUrl);
      url.hostname = "127.0.0.1";
      url.port = String(address.port);
      return url.toString();
    },
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
