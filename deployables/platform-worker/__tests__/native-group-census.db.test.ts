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
            timeLimitSeconds: 110,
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
          timeLimitSeconds: 110,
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

it.skipIf(!config)(
  "copies the streams an appending group folds from its read-only target context, each once, before rebuilding it",
  async () => {
    if (!config) throw new Error("missing census fixture");
    const admin = config.url;
    const owners = { operations: "census_operations", marketplace: "census_marketplace" } as const;
    const password = (await query<{ p: string }>(admin, "SELECT md5(random()::text) || md5(random()::text) AS p"))[0]!
      .p;
    const dir = await mkdtemp(join(tmpdir(), "native-group-census-appends-"));
    const pools: (PgTransactionalPool & { end(): Promise<void> })[] = [];
    const deployed = async (name: string) => {
      await query(admin, `CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
      await query(admin, `CREATE DATABASE ${name} OWNER ${name}`);
      const url = new URL(admin.href);
      url.username = name;
      url.password = password;
      url.pathname = "/" + name;
      const pool = createPgPool(url.href, { max: 2 }) as PgTransactionalPool & { end(): Promise<void> };
      pools.push(pool);
      await pool.query(composeModuleSchemaSql({ schemaSql: "" }));
      const store = createPostgresEventStore({ pool });
      const append = (streamId: string, eventType: string, payload: JsonObject) =>
        store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_census_fixture",
            audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
          } as Append["context"],
          events: [{ eventType, payload }],
        });
      return { url, pool, append };
    };
    try {
      const operations = await deployed(owners.operations);
      const marketplace = await deployed(owners.marketplace);
      // One reported review still stands; the deployed reaction already withdrew the other.
      for (const id of ["rvw_a", "rvw_b"])
        await marketplace.append("marketplace.review-" + id, "marketplace.review.submitted", {
          reviewId: id,
          orderId: "ord_1",
          authorAccountId: "acc_buyer",
          subjectAccountId: "acc_seller",
          authorRole: "buyer",
          rating: 4,
          feedback: "Quick and careful.",
          submittedAt: "2026-12-01T00:00:00.000Z",
          reviewWindowExpiresAt: "2027-01-30T00:00:00.000Z",
        });
      await marketplace.append("marketplace.review-rvw_b", "marketplace.review.withdrawn", {
        reviewId: "rvw_b",
        withdrawnAt: "2026-12-02T10:00:01.000Z",
        actorType: "operator",
        actorId: "usr_operator",
        reason: "Reported as spam",
      });
      for (const [i, id] of ["rvw_a", "rvw_b"].entries())
        await operations.append(
          "platform-operations.reported-content-review-" + id,
          "platform-operations.reported-content.action-recorded",
          {
            actionId: "rca_01ARZ3NDEKTSV4RRFFQ69G000" + String(i + 1),
            targetType: "review",
            targetId: id,
            action: "withdraw-review",
            note: "Reported as spam",
            operatorUserId: "usr_operator",
            recordedAt: "2026-12-02T10:00:00.000Z",
          },
        );
      // Both contexts are visible only to a read-only transaction, so a session
      // of either that was not made read-only would find no fact.
      for (const name of Object.values(owners)) {
        const url = new URL(admin.href);
        url.pathname = "/" + name;
        await query(
          url,
          "ALTER TABLE event_store_events ENABLE ROW LEVEL SECURITY; ALTER TABLE event_store_events FORCE ROW LEVEL SECURITY; CREATE POLICY census_read_only ON event_store_events FOR SELECT USING (current_setting('transaction_read_only') = 'on')",
        );
      }
      const certificates = await createCertificates(dir);
      const proxy = await startTlsProxy(certificates.serverB, { host: "127.0.0.1", port: Number(admin.port) });
      try {
        const managedCa = join(dir, "managed", managedPostgresRunnerCaFileName);
        await mkdir(join(dir, "managed"));
        await writeFile(managedCa, await readFile(certificates.caB, "utf8"));
        const verified = (plain: URL) => {
          const url = new URL(plain.href);
          url.hostname = "localhost";
          url.port = String(proxy.port);
          url.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: managedCa,
          }).toString();
          return url.href;
        };
        const census = (out: string, env: Record<string, string>) =>
          runNativeGroupCensus({
            environment: "test",
            // Three groups that fold review streams, two of them a narrower kind.
            groups: ["hold-reaction", "moderate-review", "scoring-reaction"],
            binary: config.binary,
            out: join(dir, out),
            env: {
              DATABASE_URL_PLATFORM_OPERATIONS: verified(operations.url),
              PGSSLROOTCERT: managedCa,
              CENSUS_DISPOSABLE_URL: admin.href,
              ...env,
            },
            timeoutMs: 120_000,
            timeLimitSeconds: 110,
          });
        await expect(census("missing.json", {})).rejects.toThrow("is missing");
        await dropCensusDatabases(admin);
        const record = await census("appends.json", { DATABASE_URL_MARKETPLACE: verified(marketplace.url) });
        expect(record).toMatchObject({
          target: "marketplace",
          sources: ["platform-operations", "marketplace"],
          result: "clean",
          groups: [
            { group: "hold-reaction", outcome: "completed" },
            { group: "moderate-review", outcome: "completed" },
            { group: "scoring-reaction", outcome: "completed" },
          ],
          history: [{ streams: "marketplace.review-", events: 3, later: 0 }],
          blocked: [],
          poison: [],
          ledger: [
            { key: "marketplace-review-moderation-reaction:platform-operations:v1", status: "applied", events: 2 },
          ],
        });
        // The standing review is withdrawn in the disposable store, past every copied
        // position; the withdrawn one is met as it is, and neither deployed store moved.
        const target = new URL(admin.href);
        target.pathname = "/native_census_target";
        const events =
          "SELECT stream_id AS stream, stream_version::int AS version, event_type AS type FROM event_store_events ORDER BY global_position";
        const copied = [
          { stream: "marketplace.review-rvw_a", version: 1, type: "marketplace.review.submitted" },
          { stream: "marketplace.review-rvw_b", version: 1, type: "marketplace.review.submitted" },
          { stream: "marketplace.review-rvw_b", version: 2, type: "marketplace.review.withdrawn" },
        ];
        expect(await query(target, events)).toEqual([
          ...copied,
          { stream: "marketplace.review-rvw_a", version: 2, type: "marketplace.review.withdrawn" },
        ]);
        const deployedMarketplace = new URL(admin.href);
        deployedMarketplace.pathname = "/" + owners.marketplace;
        expect(await query(deployedMarketplace, events)).toEqual(copied);
        const written = await readFile(join(dir, "appends.json"), "utf8");
        for (const secret of [password, "localhost:", "rvw_a", "acc_seller", "usr_operator", dir])
          expect(written).not.toContain(secret);
      } finally {
        await proxy.close();
      }
    } finally {
      for (const pool of pools) await pool.end();
      await dropCensusDatabases(admin);
      for (const name of Object.values(owners)) {
        await query(admin, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await query(admin, `DROP ROLE IF EXISTS ${name}`);
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
  300_000,
);

it.skipIf(!config)(
  "rebuilds a group whose reset another group's foreign key refuses, checks that key over the rebuilt rows, and reports a rebuild cut off by its time limit",
  async () => {
    if (!config) throw new Error("missing census fixture");
    const admin = config.url;
    const SOURCE_CATALOG = "census_scopes";
    const password = (await query<{ p: string }>(admin, "SELECT md5(random()::text) || md5(random()::text) AS p"))[0]!
      .p;
    await query(admin, `CREATE ROLE ${SOURCE_CATALOG} LOGIN PASSWORD '${password}'`);
    await query(admin, `CREATE DATABASE ${SOURCE_CATALOG} OWNER ${SOURCE_CATALOG}`);
    const sourcePlain = new URL(admin.href);
    sourcePlain.username = SOURCE_CATALOG;
    sourcePlain.password = password;
    sourcePlain.pathname = "/" + SOURCE_CATALOG;
    const dir = await mkdtemp(join(tmpdir(), "native-group-census-keys-"));
    let source: (PgTransactionalPool & { end(): Promise<void> }) | undefined;
    try {
      source = createPgPool(sourcePlain.href, { max: 2 }) as PgTransactionalPool & { end(): Promise<void> };
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      const store = createPostgresEventStore({ pool: source });
      const append = (streamId: string, eventType: string, payload: JsonObject) =>
        store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_census_fixture",
            audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
          } as Append["context"],
          events: [{ eventType, payload }],
        });
      await append("catalog.reference-record-ref_line", "catalog.reference-record.created", {
        referenceRecordId: "ref_line",
        typeKey: "product-line",
        key: "pokemon-trading-card-game",
        name: "Line",
        attributes: {},
        relationships: [],
      });
      const candidate = (id: string, scopeRecordId: string) =>
        append("catalog.merge-candidate-" + id, "catalog.merge-candidate.created", {
          candidateId: id,
          status: "ready",
          createdAt: "2026-12-01T00:00:00.000Z",
          snapshot: {
            identity: { scopeRecordId },
            identityFingerprint: "sha256:identity",
            syncRunIds: ["run_1"],
            matches: { catalogItemId: null, productIds: [] },
            proposedCatalogItemFacts: {},
            proposedExternalCatalogItemReferences: [],
            proposedExternalProductReferences: [],
            conflicts: [],
            warnings: [],
            fieldProvenance: [],
            promotionIntent: "create-catalog-item",
            membership: [],
          },
        });
      await candidate("cand_known", "ref_line");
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
        const census = (out: string, groups: readonly string[], timeLimitSeconds?: number) =>
          runNativeGroupCensus({
            environment: "test",
            groups,
            binary: config.binary,
            out: join(dir, out),
            env: {
              DATABASE_URL_CATALOG: sourceUrl.href,
              PGSSLROOTCERT: managedCa,
              CENSUS_DISPOSABLE_URL: admin.href,
            },
            timeoutMs: 120_000,
            timeLimitSeconds: timeLimitSeconds ?? 110,
          });
        const groups = ["reference-data", "scope-registry", "source-observe"];
        const key = { table: "catalog_merge_candidates", constraint: "catalog_merge_candidates_scope_record_fk" };
        expect(await census("clean.json", groups)).toMatchObject({
          result: "clean",
          groups: groups.map((group) => ({ group, outcome: "completed" })),
          foreignKeys: [{ ...key, holds: true }],
          blocked: [],
          poison: [],
        });
        // The key is back on the target, validated over the rebuilt candidate.
        const target = new URL(admin.href);
        target.pathname = "/native_census_target";
        expect(
          await query(
            target,
            "SELECT convalidated, (SELECT count(*)::int FROM catalog_merge_candidates) AS candidates FROM pg_constraint WHERE conname=$1",
            [key.constraint],
          ),
        ).toEqual([{ convalidated: true, candidates: 1 }]);

        // A candidate of a scope no stored fact records, which a deployed target refuses.
        await dropCensusDatabases(admin);
        await candidate("cand_orphan", "ref_absent");
        const orphan = await census("orphan.json", groups);
        expect(orphan).toMatchObject({
          result: "review",
          groups: groups.map((group) => ({ group, outcome: "completed" })),
          foreignKeys: [{ ...key, holds: false }],
        });
        expect(JSON.stringify(orphan)).not.toMatch(/cand_orphan|ref_absent/u);

        // Replaying two thousand facts takes longer than a second, so the later group starts too late.
        await dropCensusDatabases(admin);
        for (let i = 0; i < 40; i++)
          await Promise.all(
            Array.from({ length: 50 }, (_, n) =>
              append(`catalog.reference-record-ref_${i}_${n}`, "catalog.reference-record.created", {
                referenceRecordId: `ref_${i}_${n}`,
                typeKey: "game",
                key: `game-${i}-${n}`,
                name: "Game",
                attributes: {},
                relationships: [],
              }),
            ),
          );
        const late = await census("late.json", ["reference-data", "scope-registry"], 1);
        expect(late.result).toBe("review");
        expect(late.groups.map((g) => g.outcome)).toContain("time-limit");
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
