import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";

type Sample = Readonly<{ path: string; response: unknown }>;

// Keep the provisioner's URL and the parent environment out of the child.
// Never attach the input or the child's diagnostic output to a test failure.
function probe(executable: string, directory: string, input: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      [],
      {
        env: { RUNNER_TEMP: directory, GITHUB_ACTIONS: "true", SystemRoot: process.env.SystemRoot },
        timeout: 20_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const expected = error.code === 1 && stderr.trim() === 'Error: "verified login refused"';
          reject(new Error(expected ? "verified login refused" : "native fixture failed"));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("native fixture returned invalid JSON"));
        }
      },
    );
    child.stdin?.on("error", () => reject(new Error("native fixture input failed")));
    child.stdin?.end(JSON.stringify(input));
  });
}

export async function proveNativeSuggestions(options: {
  executable: string;
  setup: PgTransactionalPool;
  backend: { host: string; port: number };
  database: string;
  samples: readonly Sample[];
  vocabulary: Readonly<Record<string, string>>;
}) {
  const { setup, database, backend } = options;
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
    await copyFile(certs.caA, ca);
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
      async function through(certificate: typeof certs.serverA, secret: string, allow: boolean) {
        const proxy = await startTlsProxy(certificate, backend);
        try {
          const url = new URL(`postgresql://localhost:${proxy.port}/${database}`);
          url.username = role;
          url.password = secret;
          url.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: ca,
          }).toString();
          const result = probe(options.executable, directory, {
            database_url: url.href,
            reader_role: role,
            database,
            uris: options.samples.map(({ path }) => path),
            vocabulary: options.vocabulary,
          });
          if (allow) expect(await result).toEqual(options.samples.map(({ response }) => response));
          else await expect(result).rejects.toThrow(/^verified login refused$/);
          expect(proxy.connections()).toBeGreaterThan(0);
        } finally {
          await proxy.close();
        }
      }
      await through(certs.serverA, password, true);
      await through(certs.serverB, password, false);
      await through(certs.serverWrongName, password, false);
      await through(certs.serverA, randomUUID(), false);
      await through(certs.serverA, password, true);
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
