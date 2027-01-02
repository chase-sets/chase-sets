import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, withSchemaBootstrapLock } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { apiContextRegistry } from "../src/context-registry";
import { CONTROL_DATABASE, exportSchema, type SchemaExport } from "../src/schema-export";
import { clusterName, parityConfig } from "./native-parity/config";

const config = parityConfig();
const contexts = apiContextRegistry.map(({ contextName }) => contextName);
const names = [CONTROL_DATABASE, ...contexts];
const text = exportSchema({ contexts: apiContextRegistry });
const schema = JSON.parse(text) as SchemaExport;
const settingOf = (name: string) =>
  name === CONTROL_DATABASE
    ? "PLATFORM_CONTROL_DATABASE_URL"
    : `DATABASE_URL_${name.replaceAll("-", "_").toUpperCase()}`;
const databaseOf = (name: string) => `release_${name.replaceAll("-", "_")}`;
const password = randomBytes(18).toString("base64url");
const email = "operator@example.test";

type Settings = Readonly<Record<string, string>>;
type Ran = Readonly<{ code: number | null; lines: readonly string[] }>;

/** One after another, on the databases that the one before left. */
describe.skipIf(!config)("all that a release does in the databases, without TypeScript", { timeout: 600_000 }, () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  const said: string[] = [];
  let pools: Readonly<Record<string, PgTransactionalPool>>;
  let addresses: Settings;
  let file: string;

  beforeAll(async () => {
    if (!config) return;
    const { url, marker, major } = config;
    const addressOf = (database: string) => {
      const address = new URL(url);
      address.pathname = `/${database}`;
      return address;
    };
    const admin = createMultiContextTestPools({ admin: url.href });
    cleanups.push(() => closeMultiContextTestPools(admin));
    const fresh = await admin.admin.query<{ fresh: boolean }>(
      `SELECT current_database() = $1 AND shobj_description(d.oid, 'pg_database') = $2
          AND current_setting('server_version_num')::int / 10000 = $3
          AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN ($1, 'postgres', 'template0', 'template1')) AS fresh
        FROM pg_database d WHERE d.datname = current_database()`,
      [clusterName, `platform-api-native-parity:${marker}`, major],
    );
    if (fresh.rows[0]?.fresh !== true) throw new Error("the parity cluster is not the fresh, marked one it must be");
    for (const name of names) await admin.admin.query(`CREATE DATABASE ${databaseOf(name)}`);
    pools = createMultiContextTestPools(
      Object.fromEntries(names.map((name) => [name, addressOf(databaseOf(name)).href])),
    );
    cleanups.push(() => closeMultiContextTestPools(pools));

    const directory = await mkdtemp(join(tmpdir(), "native-bootstrap-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    file = join(directory, "schema.json");
    await writeFile(file, text);
    const certificates = await createCertificates(directory);
    const ca = join(directory, "native-bootstrap-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(url.port) });
    cleanups.push(() => proxy.close());
    const throughTls = (database: string) => {
      const address = addressOf(database);
      address.hostname = "localhost";
      address.port = String(proxy.port);
      address.search = String(new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: ca }));
      return address.href;
    };
    addresses = {
      CHASE_SETS_DEV_POSTGRES_CA: ca,
      ...Object.fromEntries(names.map((name) => [settingOf(name), throughTls(databaseOf(name))])),
    };
  });
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  const on = (name: string) => pools[name]!;

  async function bootstrap(settings: Settings = {}): Promise<Ran> {
    const child = spawn(config?.binary ?? "", ["bootstrap", file], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        DEPLOYMENT_ENVIRONMENT: "test",
        ...addresses,
        PLATFORM_ADMIN_EMAIL: email,
        PLATFORM_ADMIN_PASSWORD: password,
        CHASE_SETS_QUIESCED_DEPLOYMENTS: "chase-sets-platform-worker",
        ...settings,
      },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    said.push(output);
    return { code, lines: output.split("\n").filter(Boolean) };
  }
  const isFine = ({ code, lines }: Ran) => expect(code === 0 ? [] : lines).toEqual([]);

  /** The migrations each context's database has. The platform's own has none. */
  const ledgers = async () =>
    Object.fromEntries(
      await Promise.all(
        contexts.map(async (name) => {
          const { rows } = await on(name).query<{ id: string }>(
            "SELECT migration_id AS id FROM bounded_context_schema_migrations",
          );
          return [name, rows.map(({ id }) => id).sort()] as const;
        }),
      ),
    );
  const wanted = Object.fromEntries(
    schema.contexts.map(({ name, migrations }) => [name, migrations.map(({ id }) => id).sort()]),
  );
  /** How many events every database has. */
  const events = async () => {
    const counts = await Promise.all(
      contexts.map(async (name) => {
        const { rows } = await on(name).query<{ events: number }>(
          "SELECT count(*)::int AS events FROM event_store_events",
        );
        return [name, rows[0]!.events] as const;
      }),
    );
    return Object.fromEntries(counts.filter(([, count]) => count > 0));
  };

  it("begins nothing when a step cannot be done, or an address is missing", async () => {
    const auth = settingOf("auth");
    for (const [settings, why] of [
      [{ [auth]: "" }, `neither BOOTSTRAP_${auth} nor ${auth} is set`],
      [{ [auth]: "postgresql://me:hidden@nowhere.invalid:25061/auth" }, `BOOTSTRAP_${auth} must be a direct`],
      [{ DEPLOYMENT_ENVIRONMENT: "staging" }, "must be a direct database address"],
      [
        { DEPLOYMENT_ENVIRONMENT: "staging", PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: addresses[auth]! },
        "the databases of a preview are not all there",
      ],
    ] as const) {
      const { code, lines } = await bootstrap(settings);
      expect(code).toBe(1);
      expect(lines.at(-1)).toMatch(/^\[bootstrap\] failed after \d+ ms: /u);
      expect(lines.at(-1)).toContain(why);
    }
    for (const name of names) {
      const { rows } = await on(name).query("SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace");
      expect(rows).toHaveLength(0);
    }
  });

  it("brings empty databases to the schema, with all that a release begins with", async () => {
    // The usual addresses lead nowhere where there is a direct one.
    const direct = Object.fromEntries(
      names.flatMap((name) => {
        const setting = settingOf(name);
        return [
          [`BOOTSTRAP_${setting}`, addresses[setting]!],
          [setting, "postgresql://me:hidden@nowhere.invalid:25061/none"],
        ];
      }),
    );
    const first = await bootstrap(direct);
    isFine(first);
    expect(await ledgers()).toEqual(wanted);
    const at = (start: string) => first.lines.findIndex((line) => line.startsWith(start));
    const steps = ["[preview-databases]", "[bootstrap] Schema", "[release-start]", "[native-seed]", "[bootstrap] done"];
    expect(steps.map(at)).toEqual(steps.map(at).sort((one, other) => one - other));
    expect(steps.map(at)).not.toContain(-1);
    expect(first.lines.find((line) => line.startsWith("[native-seed] done:"))).toMatch(/\d+ missing, there now\.$/u);
    const { rows } = await on(CONTROL_DATABASE).query("SELECT worker_kind FROM platform_worker_quiesces");
    expect(rows).toHaveLength(1);
    expect(Object.keys(await events()).sort()).toEqual([
      "catalog",
      "commercial-terms",
      "identity",
      "public-presence",
      "settlement",
    ]);
  });

  it("names the tables that are still unlogged, and logs them where its environment asks for it", async () => {
    const unlogged = async () =>
      Object.fromEntries(
        await Promise.all(
          contexts.map(async (name) => {
            const { rows } = await on(name).query("SELECT FROM pg_class WHERE relkind = 'r' AND relpersistence = 'u'");
            return [name, rows.length] as const;
          }),
        ),
      );
    const before = await unlogged();
    const some = Object.values(before).filter((tables) => tables > 0);
    expect(some).not.toEqual([]);
    for (const [asked, told] of [
      [undefined, some.length],
      ["false", some.length],
      ["true", 0],
    ] as const) {
      const ran = await bootstrap(asked ? { CHASE_SETS_LOG_PROJECTION_TABLES: asked } : {});
      isFine(ran);
      expect(ran.lines.filter((line) => line.startsWith("[unlogged-tables] "))).toHaveLength(told);
      expect(await unlogged()).toEqual(told > 0 ? before : Object.fromEntries(contexts.map((name) => [name, 0])));
    }
  });

  it("finds nothing left to do once more, and leaves nothing to TypeScript", async () => {
    const before = [await ledgers(), await events()];
    const again = await bootstrap();
    isFine(again);
    expect(again.lines).toContain("[native-seed] done: nothing was missing.");
    expect(again.lines.filter((line) => line.startsWith("[bootstrap] Schema bootstrap finished "))).toHaveLength(
      names.length,
    );
    expect(again.lines.filter((line) => / with [1-9]\d* new migrations/u.test(line))).toEqual([]);
    await bootstrapPlatformControlPlane(on(CONTROL_DATABASE));
    for (const { contextName, module } of apiContextRegistry)
      await bootstrapContextDatabase(module as Parameters<typeof bootstrapContextDatabase>[0], on(contextName));
    expect([await ledgers(), await events()]).toEqual(before);
  });

  it("keeps the lock of every bootstrap until its last step, and ends with what failed", async () => {
    const auth = on("auth");
    const holder = await auth.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE identity_password_credentials IN ACCESS EXCLUSIVE MODE");
      const running = bootstrap();
      await expect
        .poll(
          async () =>
            (await auth.query("SELECT FROM pg_locks WHERE NOT granted AND locktype = 'relation'")).rows.length,
          { timeout: 120_000, interval: 50 },
        )
        .toBe(1);
      await expect(
        withSchemaBootstrapLock(auth, { lockAcquisitionTimeoutMs: 200 }, async () => "taken"),
      ).rejects.toThrow(/lock/u);
      await holder.query("ROLLBACK");
      // A statement that had waited too long ends the run, and then the next one does the rest.
      const { code, lines } = await running;
      if (code !== 0) expect(lines.at(-1)).toContain("what every bootstrap makes sure of is not all there");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await expect(
      withSchemaBootstrapLock(auth, { lockAcquisitionTimeoutMs: 10_000 }, async () => "taken"),
    ).resolves.toBe("taken");
    isFine(await bootstrap());
    const failed = await bootstrap({ PLATFORM_ADMIN_PASSWORD: "" });
    expect(failed.code).toBe(1);
    expect(failed.lines.at(-1)).toContain("what every bootstrap makes sure of is not all there");
  });

  it("tells no setting", () => {
    expect(said.length).toBeGreaterThan(6);
    const secrets = [password, email, "postgresql:", "hidden", "nowhere"];
    for (const output of said) expect(secrets.filter((secret) => output.includes(secret))).toHaveLength(0);
  });
});
