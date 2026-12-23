import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { managedPostgresRunnerCaFileName } from "@chase-sets/event-core-postgres/pool";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { runNativeGroupCensus } from "../src/native-group-census";

// A disposable PostgreSQL server owned by this fixture: its superuser login
// database carries the marker, and nothing the census creates exists yet.
const SOURCE = "census_inventory";
const CENSUS = ["native_census_target", "native_census_control"];
type Append = Parameters<ReturnType<typeof createPostgresEventStore>["appendToStream"]>[0];
type JsonObject = Append["events"][number]["payload"];

function configuration() {
  const url = process.env.NATIVE_GROUP_CENSUS_FIXTURE_URL,
    marker = process.env.NATIVE_GROUP_CENSUS_FIXTURE_MARKER,
    binary = process.env.NATIVE_GROUP_CENSUS_BINARY;
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && /^postgresql:\/\/native_group_census:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/native_group_census$/u.test(url)
      ? URL.parse(url)
      : null;
  if (!u || u.port === "5432" || !marker || !/^[a-f0-9]{64}$/u.test(marker) || !binary || !isAbsolute(binary))
    throw new Error("invalid native group census fixture");
  return { url: u, marker, binary };
}

async function query<Row = Record<string, unknown>>(url: URL | string, sql: string, values: unknown[] = []) {
  const pool = createPgPool(url.toString(), { max: 1 }) as PgTransactionalPool & { end(): Promise<void> };
  try {
    return (await pool.query<Row>(sql, values)).rows;
  } finally {
    await pool.end();
  }
}

async function dropCensusDatabases(admin: URL) {
  for (const name of CENSUS) {
    await query(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await query(admin, `DROP ROLE IF EXISTS ${name}`);
  }
}

const config = configuration();
it.skipIf(!config)(
  "censuses a group from a deployed environment's verified, read-only source into a disposable target",
  async () => {
    if (!config) throw new Error("missing census fixture");
    const admin = config.url;
    expect(
      await query(
        admin,
        `SELECT r.rolsuper AND shobj_description(d.oid,'pg_database')=$1
          AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($2::text[]))
          AND NOT EXISTS (SELECT FROM pg_database WHERE datname=ANY($2::text[])) AS fresh
         FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
        ["native-group-census:" + config.marker, [SOURCE, ...CENSUS]],
      ),
    ).toEqual([{ fresh: true }]);
    const password = (await query<{ p: string }>(admin, "SELECT md5(random()::text) || md5(random()::text) AS p"))[0]!
      .p;
    await query(admin, `CREATE ROLE ${SOURCE} LOGIN PASSWORD '${password}'`);
    await query(admin, `CREATE DATABASE ${SOURCE} OWNER ${SOURCE}`);
    const sourcePlain = new URL(admin.href);
    sourcePlain.username = SOURCE;
    sourcePlain.password = password;
    sourcePlain.pathname = "/" + SOURCE;
    const dir = await mkdtemp(join(tmpdir(), "native-group-census-fixture-"));
    let source: (PgTransactionalPool & { end(): Promise<void> }) | undefined;
    try {
      source = createPgPool(sourcePlain.href, { max: 2 }) as PgTransactionalPool & { end(): Promise<void> };
      // The deployed Inventory context's event store, appended as the domain does.
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_census_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as Append["context"];
      const set = (item: string, extra: JsonObject = {}): JsonObject => ({
        accountId: "acc_seller",
        inventoryItemId: item,
        mode: "shared-pool",
        partitions: [],
        setAt: "2026-12-01T00:00:00.000Z",
        ...extra,
      });
      let head = 0;
      const append = async (item: string, payload: JsonObject) => {
        const [fact] = await store.appendToStream({
          streamId: "inventory.channel-stock-allocation-" + item,
          expectedVersion: "any",
          context,
          events: [{ eventType: "inventory.channel-stock-allocation.set", payload }],
        });
        head = Number(fact!.globalPosition);
      };
      await append("inv_a", set("inv_a", { mode: "partitioned", partitions: [{ channel: "ebay", quantity: 2 }] }));
      await append("inv_a", set("inv_a"));
      await append("inv_b", set("inv_b"));
      // Source rows are visible only to a read-only transaction, so a census
      // whose source sessions were not made read-only would see no facts.
      const sourceAdmin = new URL(admin.href);
      sourceAdmin.pathname = "/" + SOURCE;
      const readOnlyReads = async (on: boolean) =>
        query(
          sourceAdmin,
          on
            ? "ALTER TABLE event_store_events ENABLE ROW LEVEL SECURITY; ALTER TABLE event_store_events FORCE ROW LEVEL SECURITY; DROP POLICY IF EXISTS census_read_only ON event_store_events; CREATE POLICY census_read_only ON event_store_events FOR SELECT USING (current_setting('transaction_read_only') = 'on')"
            : "ALTER TABLE event_store_events NO FORCE ROW LEVEL SECURITY",
        );
      const stored = async () =>
        (
          await source!.query<{ n: string; head: string }>(
            "SELECT count(*) AS n, max(global_position) AS head FROM event_store_events",
          )
        ).rows[0];
      const before = await stored();

      // The deployed source is reached only as a host reaches it: verify-full
      // under the managed CA, here a second authority behind its own terminator.
      const certificates = await createCertificates(dir);
      const proxy = await startTlsProxy(certificates.serverB, { host: "127.0.0.1", port: Number(admin.port) });
      try {
        const managedCa = join(dir, "managed", managedPostgresRunnerCaFileName);
        await mkdir(join(dir, "managed"));
        await writeFile(managedCa, await readFile(certificates.caB, "utf8"));
        const sourceUrl = new URL(sourcePlain.href);
        sourceUrl.hostname = "localhost";
        sourceUrl.port = String(proxy.port);
        sourceUrl.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: managedCa,
        }).toString();
        const census = (out: string) =>
          runNativeGroupCensus({
            environment: "test",
            groups: ["allocation"],
            binary: config.binary,
            out,
            env: {
              DATABASE_URL_INVENTORY: sourceUrl.href,
              PGSSLROOTCERT: managedCa,
              CENSUS_DISPOSABLE_URL: admin.href,
            },
            timeoutMs: 120_000,
          });

        await readOnlyReads(true);
        const clean = await census(join(dir, "clean.json"));
        expect(clean).toMatchObject({
          version: "native-group-census/v1",
          environment: "test",
          target: "inventory",
          sources: ["inventory"],
          result: "clean",
          groups: [{ group: "allocation", outcome: "completed" }],
          blocked: [],
          poison: [],
          ledger: [{ key: "inventory-channel-stock-allocation-projection:inventory:v1", status: "applied", events: 3 }],
          generations: [
            {
              projection: "inventory-channel-stock-allocation-projection",
              state: "active",
              rebuilding: false,
              revision: 1,
            },
          ],
        });
        expect(clean.checkpoints).toContainEqual({
          key: "inventory-channel-stock-allocation-projection:inventory:v1",
          position: String(head),
        });
        // The record is what the workflow uploads: counts only, never a URL or identifier.
        const written = await readFile(join(dir, "clean.json"), "utf8");
        expect(JSON.parse(written)).toEqual(clean);
        for (const secret of [password, "localhost:", "inv_a", "acc_seller", "tnt_census_fixture", dir])
          expect(written).not.toContain(secret);
        // The source was only read, and the census refuses a server it already used.
        await readOnlyReads(false);
        expect(await stored()).toEqual(before);
        await expect(census(join(dir, "again.json"))).rejects.toThrow("not fresh");

        // A mode outside the CHECK quarantines its stream: the census asks for review.
        await dropCensusDatabases(admin);
        await append("inv_c", set("inv_c", { mode: "bogus" }));
        await append("inv_c", set("inv_c"));
        await readOnlyReads(true);
        const review = await census(join(dir, "review.json"));
        expect(review).toMatchObject({
          result: "review",
          groups: [{ group: "allocation" }],
          blocked: [
            {
              key: "inventory-channel-stock-allocation-projection:inventory:v1",
              state: "blocked",
              streams: 1,
              deferred: 1,
            },
          ],
        });
        expect(review.poison).toHaveLength(1);
        expect(JSON.stringify(review)).not.toContain("inv_c");
        // The server log is public once the job ends, and that refused row would be quoted in it.
        expect(
          await query(
            admin,
            "SELECT rolname::text AS role, rolconfig::text[] AS settings FROM pg_roles WHERE rolname=ANY($1::text[]) ORDER BY 1",
            [CENSUS],
          ),
        ).toEqual([
          { role: "native_census_control", settings: ["log_min_messages=panic"] },
          { role: "native_census_target", settings: ["log_min_messages=panic"] },
        ]);
      } finally {
        await proxy.close();
      }
    } finally {
      await source?.end();
      await dropCensusDatabases(admin);
      await query(admin, `DROP DATABASE IF EXISTS ${SOURCE} WITH (FORCE)`);
      await query(admin, `DROP ROLE IF EXISTS ${SOURCE}`);
      await rm(dir, { recursive: true, force: true });
    }
  },
  300_000,
);

it.skipIf(!config)(
  "copies the reference rows and streams a group reads from its read-only context before rebuilding it",
  async () => {
    if (!config) throw new Error("missing census fixture");
    const admin = config.url;
    const SOURCE_CATALOG = "census_catalog";
    const password = (await query<{ p: string }>(admin, "SELECT md5(random()::text) || md5(random()::text) AS p"))[0]!
      .p;
    await query(admin, `CREATE ROLE ${SOURCE_CATALOG} LOGIN PASSWORD '${password}'`);
    await query(admin, `CREATE DATABASE ${SOURCE_CATALOG} OWNER ${SOURCE_CATALOG}`);
    const sourcePlain = new URL(admin.href);
    sourcePlain.username = SOURCE_CATALOG;
    sourcePlain.password = password;
    sourcePlain.pathname = "/" + SOURCE_CATALOG;
    const dir = await mkdtemp(join(tmpdir(), "native-group-census-reference-"));
    let source: (PgTransactionalPool & { end(): Promise<void> }) | undefined;
    try {
      source = createPgPool(sourcePlain.href, { max: 2 }) as PgTransactionalPool & { end(): Promise<void> };
      // The deployed Catalog context: its event store and the rows its seed
      // writes outside any stream, which resolved product contents reference.
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      await source.query(`CREATE TABLE catalog_product_content_types (
          content_type_id text PRIMARY KEY, key text NOT NULL UNIQUE, display_name jsonb NOT NULL,
          status text NOT NULL DEFAULT 'active', sort_order integer NOT NULL DEFAULT 100,
          discovery_search_weight numeric NULL, updated_at timestamptz NOT NULL DEFAULT now());
        CREATE TABLE catalog_product_content_inclusion_policies (
          inclusion_policy_id text PRIMARY KEY, key text NOT NULL UNIQUE, display_name jsonb NOT NULL,
          status text NOT NULL DEFAULT 'active', sort_order integer NOT NULL DEFAULT 100,
          updated_at timestamptz NOT NULL DEFAULT now());
        INSERT INTO catalog_product_content_types (content_type_id, key, display_name, discovery_search_weight)
          VALUES ('ct_card', 'card', '{"defaultLocale":"en","values":{"en":"Card"}}', 0.7),
                 ('ct_pack', 'pack', '{"defaultLocale":"en","values":{"en":"Pack"}}', NULL);
        INSERT INTO catalog_product_content_inclusion_policies (inclusion_policy_id, key, display_name)
          VALUES ('pol_random', 'randomized', '{"defaultLocale":"en","values":{"en":"Randomized"}}');`);
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_census_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as Append["context"];
      const text = (en: string) => ({ defaultLocale: "en", values: { en } });
      const metadata = (title: string) => ({
        languageCode: "en",
        title: text(title),
        subtitle: null,
        description: text(""),
      });
      // The admin page of a revised item is folded from the item's whole stream,
      // which only the source's event store holds.
      await store.appendToStream({
        streamId: "catalog.item-ci_container",
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: "catalog.catalog-item.created",
            payload: { itemId: "ci_container", ...metadata("Before") } as JsonObject,
          },
          { eventType: "catalog.catalog-item.metadata-revised", payload: metadata("After") as JsonObject },
        ],
      });
      await store.appendToStream({
        streamId: "catalog.product-contents-ci_container",
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: "catalog.product-contents.resolved",
            payload: {
              containerCatalogItemId: "ci_container",
              containerSelectedOptions: null,
              containerProductId: null,
              lines: [],
              resolvedFactHash: "hash_1",
              resolverVersion: 1,
              resolvedAt: "2026-12-01T00:00:00.000Z",
            } as JsonObject,
          },
        ],
      });
      // Every copied table and the event store are visible only to a read-only
      // transaction, so a copy over a writable source session would find nothing.
      const sourceAdmin = new URL(admin.href);
      sourceAdmin.pathname = "/" + SOURCE_CATALOG;
      for (const table of [
        "event_store_events",
        "catalog_product_content_types",
        "catalog_product_content_inclusion_policies",
      ])
        await query(
          sourceAdmin,
          `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${table} FORCE ROW LEVEL SECURITY; CREATE POLICY census_read_only ON ${table} FOR SELECT USING (current_setting('transaction_read_only') = 'on')`,
        );
      const certificates = await createCertificates(dir);
      const proxy = await startTlsProxy(certificates.serverB, { host: "127.0.0.1", port: Number(admin.port) });
      try {
        const managedCa = join(dir, "managed", managedPostgresRunnerCaFileName);
        await mkdir(join(dir, "managed"));
        await writeFile(managedCa, await readFile(certificates.caB, "utf8"));
        const sourceUrl = new URL(sourcePlain.href);
        sourceUrl.hostname = "localhost";
        sourceUrl.port = String(proxy.port);
        sourceUrl.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: managedCa,
        }).toString();
        const record = await runNativeGroupCensus({
          environment: "test",
          groups: ["catalog-item", "admin-item", "product-contents"],
          binary: config.binary,
          out: join(dir, "reference.json"),
          env: {
            DATABASE_URL_CATALOG: sourceUrl.href,
            PGSSLROOTCERT: managedCa,
            CENSUS_DISPOSABLE_URL: admin.href,
          },
          timeoutMs: 120_000,
        });
        expect(record).toMatchObject({
          target: "catalog",
          result: "clean",
          groups: [
            { group: "catalog-item", outcome: "completed" },
            { group: "admin-item", outcome: "completed" },
            { group: "product-contents", outcome: "completed" },
          ],
          reference: [
            { table: "catalog_product_content_types", rows: 2 },
            { table: "catalog_product_content_inclusion_policies", rows: 1 },
          ],
          history: [
            { streams: "catalog.item-", events: 2, later: 0 },
            { streams: "catalog.reference-record-", events: 0, later: 0 },
            { streams: "catalog.product-contents-", events: 1, later: 0 },
          ],
          blocked: [],
          poison: [],
          ledger: [
            { key: "catalog-admin-catalog-item-projection:catalog:v1", status: "applied", events: 2 },
            { key: "catalog-item-projection:catalog:v1", status: "applied", events: 2 },
            { key: "catalog-product-contents-projection:catalog:v1", status: "applied", events: 1 },
          ],
        });
        // The target holds the source's rows as its own row type.
        const target = new URL(admin.href);
        target.pathname = "/native_census_target";
        expect(
          await query(
            target,
            "SELECT content_type_id, key, display_name, discovery_search_weight::text AS weight FROM catalog_product_content_types ORDER BY 1",
          ),
        ).toEqual([
          {
            content_type_id: "ct_card",
            key: "card",
            display_name: { defaultLocale: "en", values: { en: "Card" } },
            weight: "0.7",
          },
          {
            content_type_id: "ct_pack",
            key: "pack",
            display_name: { defaultLocale: "en", values: { en: "Pack" } },
            weight: null,
          },
        ]);
        expect(
          await query(target, "SELECT inclusion_policy_id FROM catalog_product_content_inclusion_policies"),
        ).toEqual([{ inclusion_policy_id: "pol_random" }]);
        expect(
          await query(
            target,
            "SELECT catalog_item_id, title, source_stream_version::int AS version FROM catalog_admin_catalog_item_list_pages",
          ),
        ).toEqual([{ catalog_item_id: "ci_container", title: "After", version: 2 }]);
        // The copied facts are the stored ones, positions and microseconds included.
        const facts =
          "SELECT to_jsonb(e) AS fact FROM event_store_events e WHERE stream_id LIKE 'catalog.%' ORDER BY global_position";
        await query(sourceAdmin, "ALTER TABLE event_store_events NO FORCE ROW LEVEL SECURITY");
        expect(await query(target, facts)).toEqual((await source.query(facts)).rows);
        expect(
          await query(target, "SELECT stream_id, current_version::int AS version FROM event_store_streams ORDER BY 1"),
        ).toEqual([
          { stream_id: "catalog.item-ci_container", version: 2 },
          { stream_id: "catalog.product-contents-ci_container", version: 1 },
        ]);
        const written = await readFile(join(dir, "reference.json"), "utf8");
        for (const secret of [password, "ct_card", "pol_random", "ci_container", dir])
          expect(written).not.toContain(secret);
        // The source was only read.
        for (const table of ["catalog_product_content_types", "catalog_product_content_inclusion_policies"])
          await query(sourceAdmin, `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        expect((await source.query("SELECT count(*)::int AS n FROM catalog_product_content_types")).rows).toEqual([
          { n: 2 },
        ]);
      } finally {
        await proxy.close();
      }
    } finally {
      await source?.end();
      await dropCensusDatabases(admin);
      await query(admin, `DROP DATABASE IF EXISTS ${SOURCE_CATALOG} WITH (FORCE)`);
      await query(admin, `DROP ROLE IF EXISTS ${SOURCE_CATALOG}`);
      await rm(dir, { recursive: true, force: true });
    }
  },
  300_000,
);
