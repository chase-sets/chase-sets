import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
  type TlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { withNativeProbe } from "./native-suggestion-probe.test-support";
import {
  discoverySuggestionReaderViewExistsSql,
  discoverySuggestionReaderViewLockKey,
  installDiscoverySuggestionReaderView,
  lockDiscoverySuggestionReaderViewLifecycle,
} from "./suggestion-reader-view";

type Sample = Readonly<{ path: string; response: unknown }>;
export type SuggestionViewPublication = Readonly<{ kind: "readable"; title: string } | { kind: "locked" }>;

export async function proveNativeSuggestions(options: {
  executable: string;
  setup: PgTransactionalPool;
  owner: PgTransactionalPool;
  backend: { host: string; port: number };
  database: string;
  samples: readonly Sample[];
  vocabulary: Readonly<Record<string, string>>;
  exerciseRebuild: (
    assertRead: (samples: readonly Sample[]) => Promise<void>,
    assertViewPublication: (expected: SuggestionViewPublication) => Promise<void>,
  ) => Promise<void>;
}) {
  const setup: PgTransactionalPool = options.setup;
  const owner: PgTransactionalPool = options.owner;
  const { database, backend } = options;
  if (
    !["localhost", "127.0.0.1"].includes(backend.host) ||
    !/^cursor_pagination_discovery_[0-9a-f]{8}$/.test(database)
  ) {
    throw new Error("Native suggestion parity requires its generated loopback fixture.");
  }
  expect((await setup.query("SELECT current_database() AS database")).rows).toEqual([{ database }]);
  expect((await owner.query("SELECT current_user AS owner, current_database() AS database")).rows).toEqual([
    { owner: database, database },
  ]);
  expect((await owner.query(discoverySuggestionReaderViewExistsSql)).rows).toEqual([{ installed: false }]);
  const role = `suggest_reader_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "discovery-native-reader-"));
  let installed = false;
  try {
    const certs = await createCertificates(directory);
    const ca = join(directory, "digitalocean-managed-postgres-ca.pem");
    await withPgTransaction(owner, async (db) => {
      await installDiscoverySuggestionReaderView(db);
      // The second connection cannot acquire this lock until the owner's
      // installation commits, including the window when the view was absent.
      const lock = await setup.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS acquired", [
        discoverySuggestionReaderViewLockKey,
      ]);
      expect(lock.rows).toEqual([{ acquired: false }]);
    });
    installed = true;
    // This LOGIN must be visible to another connection; unlike SET LOCAL ROLE,
    // a role created in a rolled-back transaction cannot exercise database login.
    await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`).catch(() => {
      throw new Error("Could not create the disposable reader login.");
    });
    try {
      await setup.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await setup.query(`GRANT SELECT ON public.discovery_suggestion_items TO ${role}`);
      // Use an independent transaction with exactly the reader role here. The
      // Rust checks inspect both generations, so running them while the writer
      // holds the retired-table lock would test the wrong wait.
      const assertViewPublication = (expected: SuggestionViewPublication) =>
        withPgTransaction(setup, async (db) => {
          await db.query(`SET LOCAL ROLE ${role}`);
          await db.query("SET LOCAL lock_timeout = '500ms'");
          await db.query("SET LOCAL statement_timeout = '3s'");
          const read = () => db.query("SELECT title FROM public.discovery_suggestion_items WHERE status = 'active'");
          if (expected.kind === "readable") {
            expect((await read()).rows).toEqual([{ title: expected.title }]);
          } else {
            await db.query("SAVEPOINT publication_probe");
            await expect(read()).rejects.toMatchObject({ code: "55P03" });
            await db.query("ROLLBACK TO SAVEPOINT publication_probe");
          }
        });
      const sentinel = await startSentinel();
      const proxies: TlsProxy[] = [];
      try {
        async function open(certificate: typeof certs.serverA) {
          const proxy = await startTlsProxy(certificate, backend);
          proxies.push(proxy);
          return proxy;
        }
        // Keep endpoint addresses identical on both sides of the trust change.
        const a = await open(certs.serverA);
        const b = await open(certs.serverB);
        const wrongName = await open(certs.serverWrongName);
        await withNativeProbe(options.executable, directory, sentinel.port, async (probe) => {
          async function through(
            proxy: TlsProxy,
            secret: string,
            expected: "read" | "login-refusal" | "no-socket",
            samples = options.samples,
            retainedLogin?: "open" | "reuse",
          ) {
            const previous = proxy.connections();
            const url = new URL(`postgresql://localhost:${proxy.port}/${database}`);
            url.username = role;
            url.password = secret;
            url.search = new URLSearchParams({
              sslmode: "verify-full",
              uselibpqcompat: "true",
              sslrootcert: ca,
            }).toString();
            const result = probe({
              database_url: url.href,
              reader_role: role,
              database,
              uris: samples.map(({ path }) => path),
              vocabulary: options.vocabulary,
              reuse_connection: retainedLogin !== undefined,
            });
            if (expected === "read") expect(await result).toEqual(samples.map(({ response }) => response));
            else await expect(result).rejects.toThrow(/^verified login refused$/);
            if (expected === "no-socket" || retainedLogin === "reuse") expect(proxy.connections()).toBe(previous);
            else if (retainedLogin === "open") expect(proxy.connections()).toBe(previous + 1);
            else expect(proxy.connections()).toBeGreaterThan(previous);
          }
          await through(a, password, "no-socket");
          await copyFile(certs.caA, ca);
          await through(a, password, "read");
          await through(b, password, "login-refusal");
          await through(wrongName, password, "login-refusal");
          await through(a, randomUUID(), "login-refusal");
          await copyFile(certs.caB, ca);
          await through(b, password, "read");
          await through(a, password, "login-refusal");
          let retainedLogin: "open" | "reuse" = "open";
          await options.exerciseRebuild(async (samples) => {
            await through(b, password, "read", samples);
            await through(b, password, "read", samples, retainedLogin);
            retainedLogin = "reuse";
          }, assertViewPublication);
        });
        expect(sentinel.connections()).toBe(0);
      } finally {
        await Promise.all([sentinel, ...proxies].map((proxy) => proxy.close()));
      }
    } finally {
      // Only grants to this newly created random role, and only in this database.
      await setup.query(`REVOKE ALL PRIVILEGES ON public.discovery_suggestion_items FROM ${role}`);
      await setup.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`);
      await setup.query(`DROP ROLE ${role}`);
    }
  } finally {
    try {
      if (installed) {
        await withPgTransaction(owner, async (db) => {
          await lockDiscoverySuggestionReaderViewLifecycle(db);
          await db.query("DROP VIEW public.discovery_suggestion_items");
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
