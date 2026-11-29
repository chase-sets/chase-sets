import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
  type TlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { withNativeProbe } from "./native-suggestion-probe.test-support";

type Sample = Readonly<{ path: string; response: unknown }>;

export async function proveNativeSuggestions(options: {
  executable: string;
  setup: PgTransactionalPool;
  backend: { host: string; port: number };
  database: string;
  samples: readonly Sample[];
  vocabulary: Readonly<Record<string, string>>;
}) {
  const setup: PgTransactionalPool = options.setup;
  const { database, backend } = options;
  if (
    !["localhost", "127.0.0.1"].includes(backend.host) ||
    !/^cursor_pagination_discovery_[0-9a-f]{8}$/.test(database)
  ) {
    throw new Error("Native suggestion parity requires its generated loopback fixture.");
  }
  expect((await setup.query("SELECT current_database() AS database")).rows).toEqual([{ database }]);
  const role = `suggest_reader_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "discovery-native-reader-"));
  try {
    const certs = await createCertificates(directory);
    const ca = join(directory, "digitalocean-managed-postgres-ca.pem");
    // This LOGIN must be visible to another connection; unlike SET LOCAL ROLE,
    // a role created in a rolled-back transaction cannot exercise database login.
    await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`).catch(() => {
      throw new Error("Could not create the disposable reader login.");
    });
    try {
      await setup.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await setup.query(`GRANT SELECT
        (catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple)
        ON public.discovery_search_items TO ${role}`);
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
          async function through(proxy: TlsProxy, secret: string, expected: "read" | "login-refusal" | "no-socket") {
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
              uris: options.samples.map(({ path }) => path),
              vocabulary: options.vocabulary,
            });
            if (expected === "read") expect(await result).toEqual(options.samples.map(({ response }) => response));
            else await expect(result).rejects.toThrow(/^verified login refused$/);
            if (expected === "no-socket") expect(proxy.connections()).toBe(previous);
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
        });
        expect(sentinel.connections()).toBe(0);
      } finally {
        await Promise.all([sentinel, ...proxies].map((proxy) => proxy.close()));
      }
    } finally {
      // Only grants to this newly created random role, and only in this database.
      await setup.query(`REVOKE ALL PRIVILEGES ON TABLE public.discovery_search_items FROM ${role}`);
      await setup.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`);
      await setup.query(`DROP ROLE ${role}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
