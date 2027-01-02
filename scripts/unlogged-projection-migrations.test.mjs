import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const contexts = [
  "auth",
  "catalog",
  "checkout",
  "commercial-terms",
  "discovery",
  "fulfillment",
  "identity",
  "inventory",
  "marketplace",
  "ordering",
  "payments",
  "platform-operations",
  "pricing",
  "public-presence",
  "settlement",
];

const durableTables = [
  "event_store_events",
  "event_store_streams",
  "event_projection_checkpoints",
  "event_subscription_checkpoints",
  "notification_outbox",
  "identity_agent_webhook_deliveries",
  "identity_account_display_name_reservations",
  "identity_session_tokens",
  "identity_magic_link_tokens",
  "identity_linked_platform_authorizations",
  "fulfillment_postage_label_operations",
  "fulfillment_postage_provider_events",
  "inventory_item_adjustment_idempotency",
  "ordering_offer_acceptance_inputs",
  "ordering_ended_offer_batches",
  "ordering_offer_order_admissions",
  "ordering_payment_capture_inputs",
  "ordering_payment_deadline_inputs",
  "payments_order_cancellation_refund_effects",
  "payments_support_refund_effects",
  "payments_provider_idempotency_keys",
  "payments_provider_operations",
  "payments_wallet_funding_creation_reservations",
  "payments_provider_webhook_events",
  "platform_policy_documents",
  "platform_policy_document_history",
  "settlement_provider_idempotency_keys",
  "settlement_provider_operations",
  "settlement_money_movement_webhook_events",
];

const catalogExclusions = new Map([
  [
    "catalog_items",
    "Event-projected; FK-coupled to API-computed catalog_resolved_product_contents; component lacks a complete crash-rebuild contract",
  ],
  [
    "catalog_item_display_identity_recompute_work",
    "Operational recompute work queue without a declared projection reset contract",
  ],
  ["catalog_admin_catalog_item_detail_pages", "FK-coupled to logged table catalog_items"],
  ["catalog_admin_catalog_item_list_pages", "FK-coupled to logged table catalog_items"],
  ["catalog_external_catalog_item_references", "FK-coupled to logged table catalog_items"],
  ["catalog_external_product_references", "FK-coupled to logged table catalog_items"],
  ["catalog_item_display_identities", "FK-coupled to logged table catalog_items"],
  ["catalog_resolved_product_contents", "FK-coupled to logged table catalog_items"],
  ["catalog_item_product_measures", "FK-coupled to logged table catalog_items"],
  ["catalog_product_content_types", "FK-coupled to logged table catalog_resolved_product_contents"],
  ["catalog_product_content_inclusion_policies", "FK-coupled to logged table catalog_resolved_product_contents"],
  [
    "catalog_product_measure_profiles",
    "Seed-written Product Measure Profiles; no event stream or projection replays them",
  ],
]);

function readMigration(contextName) {
  const path = resolve(
    "bounded-contexts",
    contextName,
    "support",
    "runtime-support",
    "unlogged-projection-migrations.ts",
  );
  const source = readFileSync(path, "utf8");
  // A context's migration file may append more than one migration entry over
  // time (e.g. a later entry retiring tables an earlier entry converted).
  // Every "statements: [...]" block is collected, in file order, and
  // flattened into one timeline -- callers below reason about ordering
  // (lock_timeout before ALTER/DROP, FK drop before re-add) across the whole
  // ledger, not per migration entry.
  const statementsBlocks = [...source.matchAll(/statements:\s*\[([\s\S]*?)\](?:,\s*)?\n\s*}/g)];

  if (statementsBlocks.length === 0) {
    throw new Error(`Could not read migration statements for ${contextName}.`);
  }

  return {
    source,
    statements: statementsBlocks.flatMap((statementsBlock) =>
      [...statementsBlock[1].matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`)),
    ),
  };
}

function collectSchemaFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return collectSchemaFiles(path);
    }

    return entry.name.endsWith("schema.ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const policyProjectionName = "platform-policy-document-projection";
const policyTables = ["platform_policy_documents", "platform_policy_document_history"];
const policyTableSetUnloggedPattern = new RegExp(
  `(?:ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:${policyTables.join("|")})\\s+SET\\s+UNLOGGED` +
    `|CREATE\\s+UNLOGGED\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:${policyTables.join("|")}))\\b`,
  "i",
);

function listContextNames() {
  return readdirSync(resolve("bounded-contexts"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

// Every file a context can declare boot SQL or a migration ledger in, not only
// the unlogged-projection ledgers of the contexts listed above.
function collectMigrationSourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : collectMigrationSourceFiles(path);
    }

    return /(?:schema|migrations)\.ts$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function readPolicyProjectionGroups() {
  return listContextNames().flatMap((contextName) => {
    const manifestPath = resolve("bounded-contexts", contextName, "context.json");

    if (!existsSync(manifestPath)) {
      return [];
    }

    return (JSON.parse(readFileSync(manifestPath, "utf8")).projectionGroups ?? [])
      .filter((group) => group.projectionName === policyProjectionName)
      .map((group) => ({ contextName, resetStrategy: group.resetStrategy, ownedTables: group.ownedTables }));
  });
}

function readForeignKeys() {
  const relationships = new Map();

  for (const contextName of contexts) {
    const contextDirectory = resolve("bounded-contexts", contextName);

    for (const schemaFile of collectSchemaFiles(contextDirectory)) {
      const source = readFileSync(schemaFile, "utf8");

      for (const tableMatch of source.matchAll(
        /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z][a-z0-9_]*)\s*\(([\s\S]*?)\);/g,
      )) {
        const sourceTable = tableMatch[1];
        const body = tableMatch[2];
        const explicitForeignKeyPattern =
          /CONSTRAINT\s+([a-z][a-z0-9_]*)\s+FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+([a-z][a-z0-9_]*)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/gi;

        for (const foreignKeyMatch of body.matchAll(explicitForeignKeyPattern)) {
          recordForeignKey(relationships, {
            contextName,
            sourceTable,
            constraintName: foreignKeyMatch[1],
            sourceColumns: readColumnList(foreignKeyMatch[2]),
            targetTable: foreignKeyMatch[3],
            targetColumns: readColumnList(foreignKeyMatch[4]),
            onDelete: foreignKeyMatch[5]?.replace(/\s+/g, " ").toUpperCase(),
          });
        }

        const inlineForeignKeyPattern =
          /^\s*([a-z][a-z0-9_]*)\s+[^,\n]*?\bREFERENCES\s+([a-z][a-z0-9_]*)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION))?/gim;

        for (const foreignKeyMatch of body.matchAll(inlineForeignKeyPattern)) {
          const sourceColumns = [foreignKeyMatch[1]];
          recordForeignKey(relationships, {
            contextName,
            sourceTable,
            constraintName: `${sourceTable}_${sourceColumns.join("_")}_fkey`,
            sourceColumns,
            targetTable: foreignKeyMatch[2],
            targetColumns: readColumnList(foreignKeyMatch[3]),
            onDelete: foreignKeyMatch[4]?.replace(/\s+/g, " ").toUpperCase(),
          });
        }
      }
    }
  }

  return [...relationships.values()];
}

function readColumnList(value) {
  return value.split(",").map((column) => column.trim());
}

function recordForeignKey(relationships, relationship) {
  const key = `${relationship.sourceTable}.${relationship.constraintName}`;
  relationships.set(key, relationship);
}

function addForeignKeyStatement(relationship) {
  const onDelete = relationship.onDelete ? ` ON DELETE ${relationship.onDelete}` : "";
  return `ALTER TABLE ${relationship.sourceTable} ADD CONSTRAINT ${relationship.constraintName} FOREIGN KEY (${relationship.sourceColumns.join(
    ", ",
  )}) REFERENCES ${relationship.targetTable} (${relationship.targetColumns.join(", ")})${onDelete} NOT VALID;`;
}

function readNativelyUnloggedTables() {
  const nativelyUnloggedTables = new Set();

  for (const contextName of contexts) {
    const contextDirectory = resolve("bounded-contexts", contextName);

    for (const schemaFile of collectSchemaFiles(contextDirectory)) {
      const source = readFileSync(schemaFile, "utf8");

      for (const tableMatch of source.matchAll(
        /CREATE\s+UNLOGGED\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z][a-z0-9_]*)\s*\(/g,
      )) {
        nativelyUnloggedTables.add(tableMatch[1]);
      }
    }
  }

  return nativelyUnloggedTables;
}

// A table created with CREATE UNLOGGED TABLE has no "SET UNLOGGED" migration
// statement of its own -- real PostgreSQL still accepts an FK between it and
// an ALTER-converted unlogged table, so both origins count as unlogged here.
function isEffectivelyUnlogged(tableName, statements, nativelyUnloggedTables) {
  return statements.includes(`ALTER TABLE ${tableName} SET UNLOGGED;`) || nativelyUnloggedTables.has(tableName);
}

function findInconsistentRelationships(relationships, migrations, nativelyUnloggedTables) {
  const inconsistentRelationships = [];

  for (const relationship of relationships) {
    const statements = migrations.get(relationship.contextName) ?? [];
    const sourceIsUnlogged = isEffectivelyUnlogged(relationship.sourceTable, statements, nativelyUnloggedTables);
    const targetIsUnlogged = isEffectivelyUnlogged(relationship.targetTable, statements, nativelyUnloggedTables);

    if (sourceIsUnlogged !== targetIsUnlogged) {
      inconsistentRelationships.push(`${relationship.sourceTable} -> ${relationship.targetTable}`);
    }
  }

  return inconsistentRelationships;
}

function isSupportedAlterStatement(statement) {
  return (
    /^ALTER TABLE (?:IF EXISTS )?[a-z][a-z0-9_]* SET UNLOGGED;$/.test(statement) ||
    /^ALTER TABLE [a-z][a-z0-9_]* DROP CONSTRAINT IF EXISTS [a-z][a-z0-9_]*;$/.test(statement) ||
    /^ALTER TABLE [a-z][a-z0-9_]* ADD CONSTRAINT [a-z][a-z0-9_]* FOREIGN KEY \([a-z0-9_, ]+\) REFERENCES [a-z][a-z0-9_]* \([a-z0-9_, ]+\)(?: ON DELETE (?:CASCADE|SET NULL|RESTRICT|NO ACTION))? NOT VALID;$/.test(
      statement,
    ) ||
    /^ALTER TABLE [a-z][a-z0-9_]* VALIDATE CONSTRAINT [a-z][a-z0-9_]*;$/.test(statement)
  );
}

// A crash or a failover empties an unlogged table, and filling the large ones again takes hours. A bootstrap logs what
// is unlogged, but it may have no time left for a new one, and fails where a logged table refers to one that is made
// unlogged. So no schema or migration makes further ones. Those from before stay, because their migrations are recorded.
const unloggedBefore = { statements: 238, digest: "c68f7d94a3812557" };

function unloggedStatements() {
  const files = execFileSync(
    "git",
    [
      "grep",
      "--untracked",
      "-liE",
      "unlogged",
      "--",
      "*.ts",
      "*.mjs",
      "*.sql",
      "*.rs",
      ":!scripts/*",
      ":!*.test.ts",
      ":!*test-support*",
      ":!*tests.rs",
      ":!*/tests/*",
      ":!*/__tests__/*",
    ],
    { encoding: "utf8" },
  );
  // No word boundary in front: a generated schema has an escaped line break there.
  const statement =
    /(?:create\s+unlogged\s+table\s+(?:if\s+not\s+exists\s+)?|alter\s+table\s+(?:if\s+exists\s+)?)[^\s;]+(?:\s+set\s+unlogged)?/giu;
  return files
    .trim()
    .split("\n")
    .flatMap((file) => [...readFileSync(file, "utf8").matchAll(statement)].map(([text]) => `${file}: ${text}`))
    .filter((line) => /unlogged/iu.test(line.slice(line.indexOf(": "))))
    .map((line) => line.replaceAll(/\s+/gu, " "))
    .sort();
}

describe("new unlogged tables", () => {
  it("are made by no schema or migration", () => {
    const found = unloggedStatements();
    const digest = createHash("sha256").update(found.join("\n")).digest("hex").slice(0, 16);

    expect(
      { statements: found.length, digest },
      "Create new tables with CREATE TABLE. Take these values only after an old statement was removed or moved.",
    ).toEqual(unloggedBefore);
  });
});

describe("tables that a runbook empties by hand", () => {
  // What a group owns can also hold state that commands, jobs or providers wrote, and no event restores that.
  const restoredByEvents = {
    "discovery-market-projection": [
      "bounded-contexts/discovery/support/market-support/projection.ts",
      "bounded-contexts/discovery/support/market-support/market-projection-runner/",
      // Fills a new column once, as a replay does.
      "bounded-contexts/discovery/support/market-support/schema.ts",
      // Only a test calls it.
      "bounded-contexts/discovery/features/search/read-model/relevance-evaluation.ts",
    ],
    "discovery-category-projection": [
      "bounded-contexts/discovery/features/categories/read-model/projection.ts",
      "bounded-contexts/discovery/features/categories/read-model/category-projection-backend/",
    ],
  };
  const names = (text) => [...text.matchAll(/[a-z][a-z0-9_]+/gu)].map(([name]) => name);
  const files = (pattern, ...paths) =>
    execFileSync("git", ["grep", "--untracked", "-liE", pattern, "--", ...paths], { encoding: "utf8" })
      .trim()
      .split("\n");

  it("are whole groups, and only their projection writes them", () => {
    const emptied = files("truncate ", "docs/*.md").flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/^\s*TRUNCATE\b([^;]*);/gimu)].map(([, tables]) => {
        expect(tables, file).not.toMatch(/cascade/iu);
        return names(tables).sort();
      }),
    );
    const groups = JSON.parse(readFileSync("bounded-contexts/discovery/context.json", "utf8")).projectionGroups;
    const owned = Object.keys(restoredByEvents).map((name) =>
      [...groups.find((group) => group.projectionName === name).ownedTables].sort(),
    );
    expect(emptied.sort()).toEqual(owned.sort());

    for (const [index, writers] of Object.values(restoredByEvents).entries()) {
      const tables = groups.find((group) => group.projectionName === Object.keys(restoredByEvents)[index]).ownedTables;
      const any = `(?:${tables.join("|")})`;
      // In a statement, or as the table that a helper such as upsertRow is given.
      const writes = new RegExp(
        `\\b(?:insert\\s+into|update|delete\\s+from|merge\\s+into)\\s+(?:only\\s+)?${any}\\b|\\w*table\\w*\\s*[:=]\\s*["'\`]${any}["'\`]`,
        "iu",
      );
      const others = files(tables.join("|"), "*.ts", "*.rs", "*.mjs", "*.sql", ":!*test*", ":!*/schema.sql")
        .filter((file) => writes.test(readFileSync(file, "utf8").replaceAll("\\n", " ")))
        .filter((file) => !writers.some((writer) => file.startsWith(writer)));
      expect(others).toEqual([]);
    }
  });
});

describe("unlogged projection migration ledgers", () => {
  it.each(contexts)("registers the %s migration with bounded locking", (contextName) => {
    const migration = readMigration(contextName);
    const contextModule = readFileSync(resolve("bounded-contexts", contextName, "index.ts"), "utf8");
    const statements = migration.statements;
    const lockStatementIndex = statements.indexOf("SET lock_timeout = '5s';");
    const firstAlterIndex = statements.findIndex((statement) => statement.startsWith("ALTER TABLE "));

    expect(lockStatementIndex).toBeGreaterThanOrEqual(0);
    expect(firstAlterIndex).toBeGreaterThan(lockStatementIndex);
    expect(contextModule).toContain("UnloggedProjectionSchemaMigrations");
    expect(statements.filter((statement) => statement.startsWith("ALTER TABLE ")).length).toBeGreaterThan(0);
    expect(
      statements.filter((statement) => statement.startsWith("ALTER TABLE ")).every(isSupportedAlterStatement),
    ).toBe(true);
  });

  it("keeps every foreign-key relationship persistence-consistent during and after conversion", () => {
    const migrations = new Map(contexts.map((contextName) => [contextName, readMigration(contextName).statements]));
    const nativelyUnloggedTables = readNativelyUnloggedTables();
    const relationships = readForeignKeys();

    expect(findInconsistentRelationships(relationships, migrations, nativelyUnloggedTables)).toEqual([]);

    for (const relationship of relationships) {
      const statements = migrations.get(relationship.contextName);
      const sourceConversionIndex = statements.indexOf(`ALTER TABLE ${relationship.sourceTable} SET UNLOGGED;`);
      const targetConversionIndex = statements.indexOf(`ALTER TABLE ${relationship.targetTable} SET UNLOGGED;`);

      if (sourceConversionIndex < 0) {
        // The source table has no ALTER conversion of its own to sequence
        // against -- either it was created unlogged from birth (its FK is
        // established directly by CREATE UNLOGGED TABLE, with nothing to
        // drop/re-add) or it is still logged, which the consistency check
        // above already covers.
        continue;
      }

      const relevantConversionIndices = [sourceConversionIndex, targetConversionIndex].filter((index) => index >= 0);
      const dropStatement = `ALTER TABLE ${relationship.sourceTable} DROP CONSTRAINT IF EXISTS ${relationship.constraintName};`;
      const addStatement = addForeignKeyStatement(relationship);
      const validateStatement = `ALTER TABLE ${relationship.sourceTable} VALIDATE CONSTRAINT ${relationship.constraintName};`;
      const dropIndex = statements.indexOf(dropStatement);
      const addIndex = statements.indexOf(addStatement);
      const validateIndex = statements.indexOf(validateStatement);

      expect(
        dropIndex,
        `Missing FK drop for ${relationship.sourceTable} -> ${relationship.targetTable}`,
      ).toBeGreaterThanOrEqual(0);
      expect(dropIndex).toBeLessThan(Math.min(...relevantConversionIndices));
      expect(
        addIndex,
        `Missing NOT VALID FK restore for ${relationship.sourceTable} -> ${relationship.targetTable}`,
      ).toBeGreaterThan(Math.max(...relevantConversionIndices));
      expect(
        validateIndex,
        `Missing FK validation for ${relationship.sourceTable} -> ${relationship.targetTable}`,
      ).toBeGreaterThan(addIndex);
    }
  });

  it("flags a CREATE UNLOGGED table's foreign key to a table that never converts", () => {
    const relationships = [
      {
        contextName: "fulfillment",
        sourceTable: "fulfillment_test_native_unlogged_child",
        constraintName: "fulfillment_test_native_unlogged_child_parent_id_fkey",
        sourceColumns: ["parent_id"],
        targetTable: "fulfillment_test_never_converted_parent",
        targetColumns: ["parent_id"],
        onDelete: undefined,
      },
    ];
    const migrations = new Map([["fulfillment", []]]);
    const nativelyUnloggedTables = new Set(["fulfillment_test_native_unlogged_child"]);

    expect(findInconsistentRelationships(relationships, migrations, nativelyUnloggedTables)).toEqual([
      "fulfillment_test_native_unlogged_child -> fulfillment_test_never_converted_parent",
    ]);
  });

  it("records Catalog logged-table exclusions and never converts them", () => {
    const migration = readMigration("catalog");
    const nativelyUnloggedTables = readNativelyUnloggedTables();
    const recordedExclusions = new Map(
      [...migration.source.matchAll(/tableName:\s*"([^"]+)",\s*reason:\s*"([^"]+)"/g)].map((match) => [
        match[1],
        match[2],
      ]),
    );

    expect(recordedExclusions).toEqual(catalogExclusions);

    for (const tableName of catalogExclusions.keys()) {
      expect(migration.statements).not.toContain(`ALTER TABLE ${tableName} SET UNLOGGED;`);
      expect(nativelyUnloggedTables.has(tableName)).toBe(false);
    }
  });

  it("keeps source-of-truth, checkpoint, outbox, token, webhook, reaction, and idempotency tables logged", () => {
    const migrations = contexts.map((contextName) => readMigration(contextName).source).join("\n");
    const nativelyUnloggedTables = readNativelyUnloggedTables();

    for (const tableName of durableTables) {
      expect(migrations).not.toContain(`ALTER TABLE ${tableName} SET UNLOGGED`);
      expect(nativelyUnloggedTables.has(tableName)).toBe(false);
    }
  });
});

describe("policy document tables", () => {
  it("are kept through a rebuild by every context that declares the policy projection group", () => {
    const groups = readPolicyProjectionGroups();

    expect(groups.map((group) => group.contextName)).toEqual(expect.arrayContaining(["ordering", "payments"]));
    expect(groups.filter((group) => group.resetStrategy !== "replay-only")).toEqual([]);
    expect(groups.filter((group) => JSON.stringify(group.ownedTables) !== JSON.stringify(policyTables))).toEqual([]);
  });

  it("are set unlogged by no schema or migration source", () => {
    const sharedSchemaFile = resolve("infrastructure", "platform-policy", "schema.ts");
    const sourceFiles = [
      sharedSchemaFile,
      ...listContextNames().flatMap((contextName) =>
        collectMigrationSourceFiles(resolve("bounded-contexts", contextName)),
      ),
    ];

    expect(readFileSync(sharedSchemaFile, "utf8")).toContain("CREATE TABLE IF NOT EXISTS platform_policy_documents (");
    expect(sourceFiles).toContain(
      resolve("bounded-contexts", "payments", "support", "runtime-support", "unlogged-projection-migrations.ts"),
    );
    expect(sourceFiles.filter((file) => policyTableSetUnloggedPattern.test(readFileSync(file, "utf8")))).toEqual([]);
  });

  it("get the stream version ledger in every context that folds the policy schema", () => {
    const folding = listContextNames().filter((contextName) => {
      const contextDirectory = resolve("bounded-contexts", contextName);

      return [join(contextDirectory, "index.ts"), ...collectMigrationSourceFiles(contextDirectory)].some(
        (file) => existsSync(file) && /\bplatformPolicySchemaSql\b/.test(readFileSync(file, "utf8")),
      );
    });

    expect(folding).toEqual(expect.arrayContaining(readPolicyProjectionGroups().map((group) => group.contextName)));
    expect(
      folding.filter(
        (contextName) =>
          !/\.\.\.platformPolicySchemaMigrations\b/.test(
            readFileSync(resolve("bounded-contexts", contextName, "index.ts"), "utf8"),
          ),
      ),
    ).toEqual([]);
  });

  it("recognizes each statement that would make a policy table unlogged", () => {
    for (const statement of [
      "ALTER TABLE platform_policy_documents SET UNLOGGED;",
      "ALTER TABLE IF EXISTS platform_policy_document_history SET UNLOGGED;",
      "CREATE UNLOGGED TABLE IF NOT EXISTS platform_policy_documents (",
    ]) {
      expect(policyTableSetUnloggedPattern.test(statement), statement).toBe(true);
    }
    for (const statement of [
      "ALTER TABLE platform_policy_documents SET LOGGED;",
      "ALTER TABLE payments_wallet_funding_pages SET UNLOGGED;",
      "CREATE TABLE IF NOT EXISTS platform_policy_document_history (",
    ]) {
      expect(policyTableSetUnloggedPattern.test(statement), statement).toBe(false);
    }
  });
});
