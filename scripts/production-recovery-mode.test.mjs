import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isTestOnlyOrDocumentationFile } from "./change-scope.mjs";
import {
  PRODUCTION_RECOVERY_MODE_VERSION,
  classifyProductionRecoveryMode,
  findCommitFilesNaming,
  parseProductionRecoveryModeArgs,
  readAddedLines,
  readRebuildableTables,
} from "./production-recovery-mode.mjs";

const RELEASE_COMMIT = "a".repeat(40);
const BASE_COMMIT = "b".repeat(40);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// Classifies a release that changed these files by adding these lines to them. `tree` holds the files of the release,
// and `baseTree` those of the commit production runs when they differ. A file that is not listed is empty.
function classify(added, { tree = {}, baseTree = tree, ...options } = {}) {
  const treeOf = (commit) => (commit === BASE_COMMIT ? baseTree : tree);
  return classifyProductionRecoveryMode(
    {
      releaseCommit: RELEASE_COMMIT,
      baseCommit: BASE_COMMIT,
      changedFilesJson: JSON.stringify(Object.keys(added)),
      forceRestorePoint: false,
      recoveryReason: "",
      checkedAt: "2026-07-01T12:00:00.000Z",
      ...options,
    },
    {
      readAddedLines: () =>
        Object.entries(added).flatMap(([filePath, lines]) =>
          lines.map((line) => (typeof line === "string" ? { filePath, line } : { filePath, ...line })),
        ),
      listFiles: (commit, directory) => Object.keys(treeOf(commit)).filter((name) => name.startsWith(`${directory}/`)),
      readFile: (commit, filePath) => {
        const text = treeOf(commit)[filePath] ?? "";
        if (text instanceof Error) throw text;
        return text;
      },
      findFilesNaming: (commit, words) => {
        if (treeOf(commit).searchFails) throw new Error("fatal: bad object");
        return Object.entries(treeOf(commit))
          .filter(([, text]) => typeof text === "string" && text.includes(words))
          .map(([name]) => name);
      },
    },
  );
}

// The projection groups of a context manifest, each given as [reset strategy, ...owned tables].
const manifest = (...groups) =>
  JSON.stringify({
    projectionGroups: groups.map(([resetStrategy, ...ownedTables]) => ({ resetStrategy, ownedTables })),
  });

// Adds the lines of a file to a release as a diff would, each with its place in the file.
const addedAt = (text, ...lineNumbers) => {
  const lines = text.split("\n");
  return lineNumbers.map((lineNumber) => ({ line: lines[lineNumber - 1], lineNumber }));
};

describe("production-recovery-mode", () => {
  it("relies on point-in-time recovery for screens, projections and new tables, money contexts included", () => {
    const { record, passesRecoveryModeGate } = classify({
      "deployables/admin-web/app/routes/index.tsx": ["<Button />"],
      "bounded-contexts/payments/features/payments/domain/domain.ts": ["return amount - refunded;"],
      "bounded-contexts/settlement/features/wallets/read-model/queries.ts": ["DELETE FROM wallet_pages WHERE id = $1"],
      "bounded-contexts/ordering/features/orders/read-model/schema.ts": [
        "CREATE TABLE IF NOT EXISTS order_notes (id text PRIMARY KEY);",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS note text;",
        "CREATE TRIGGER orders_touch BEFORE UPDATE ON orders",
        "ON CONFLICT (id) DO UPDATE SET note = excluded.note",
        "ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_state_check;",
      ],
      "bounded-contexts/inventory/ui/messages.ts": ['rename: "Rename to a shorter name"'],
    });

    expect(passesRecoveryModeGate).toBe(true);
    expect(record).toMatchObject({
      schemaVersion: PRODUCTION_RECOVERY_MODE_VERSION,
      mode: "pitr",
      restorePointRequired: false,
      result: "success",
      matchedRules: [],
      fallbackRestoreProcedure:
        "Use DigitalOcean managed Postgres PITR/backups to create a new cluster, then replay projections from the event store.",
    });
  });

  it.each([
    ["bounded-contexts/catalog/features/items/read-model/store.ts", "await db.query(`DROP TABLE ${name}`);"],
    ["bounded-contexts/catalog/features/items/read-model/schema.ts", "ALTER TABLE items DROP COLUMN note;"],
    ["infrastructure/platform-runtime/control-plane.ts", "alter table jobs alter column state type text;"],
    ["infrastructure/platform-runtime/control-plane.ts", "TRUNCATE jobs, job_steps;"],
    ["bounded-contexts/auth/support/runtime-support/sessions.ts", "ALTER TABLE sessions RENAME TO old_sessions;"],
    ["bounded-contexts/auth/support/runtime-support/unlogged.ts", "ALTER TABLE pages SET UNLOGGED;"],
    ["bounded-contexts/auth/support/runtime-support/sessions.ts", "ALTER TABLE sessions RENAME note TO remark;"],
    ["bounded-contexts/auth/support/runtime-support/sessions.ts", "ALTER TABLE sessions DROP note;"],
    ["bounded-contexts/auth/support/runtime-support/sessions.ts", "ALTER TABLE sessions ALTER note TYPE int;"],
    ["bounded-contexts/public-presence/features/promo-bar/api/seed.ts", "  dataStep: clearUnbackedClaims,"],
    ["bounded-contexts/pricing/features/engine/read-model/migrations.ts", "UPDATE prices"],
    ["bounded-contexts/pricing/features/engine/read-model/migrations.ts", "update prices set cents = 0"],
    ["bounded-contexts/pricing/features/engine/read-model/migrations/backfill.ts", "DELETE FROM prices"],
    ["bounded-contexts/pricing/features/engine/read-model/price-schema.ts", 'UPDATE "prices" SET cents = 0;'],
  ])("requires a precreated fork when %s adds %s", (filePath, line) => {
    expect(classify({ [filePath]: ["const a = 1;", line, line] }).record).toMatchObject({
      mode: "precreated-fork",
      restorePointRequired: true,
      matchedRules: [{ filePath, ruleId: "stored-data-statement" }],
    });
  });

  it.each([
    ["infrastructure/digitalocean/platform/database.tf", "production-database-topology"],
    ["scripts/production-db-restore-point.mjs", "restore-point-helper"],
  ])("requires a precreated fork for any change to %s", (filePath, ruleId) => {
    expect(classify({ [filePath]: [] }).record).toMatchObject({
      mode: "precreated-fork",
      restorePointRequired: true,
      matchedRules: [{ filePath, ruleId }],
    });
  });

  it("needs no fork for tests and documents, whatever they contain", () => {
    const files = {
      "bounded-contexts/payments/features/payments/read-model/schema.test.ts": ["DROP TABLE payments;"],
      "bounded-contexts/checkout/AGENTS.md": ["TRUNCATE carts"],
      "infrastructure/event-core-postgres/event-store.db.test.ts": ["TRUNCATE events;"],
    };
    expect(classify(files).record).toMatchObject({
      mode: "pitr",
      matchedRules: [],
      changedFiles: Object.keys(files),
    });
  });

  it("requires a precreated fork when the release's own text cannot be read", () => {
    const unread = {
      mode: "precreated-fork",
      restorePointRequired: true,
      matchedRules: [{ ruleId: "release-diff-unread" }],
    };
    const files = '["deployables/admin-web/app/routes/index.tsx"]';
    for (const [baseCommit, changedFilesJson] of [
      [undefined, files],
      ["", files],
      ["", "[]"],
      ["main", files],
      ["c".repeat(40), files],
    ]) {
      const options = { releaseCommit: RELEASE_COMMIT, baseCommit, changedFilesJson, forceRestorePoint: false };
      const { record, passesRecoveryModeGate } = classifyProductionRecoveryMode({
        ...options,
        recoveryReason: "",
        checkedAt: "2026-07-01T12:00:00.000Z",
      });
      expect(record).toMatchObject(unread);
      expect(passesRecoveryModeGate).toBe(true);
    }
  });

  it("reads the lines a release added since it left the base, with the file that holds them", () => {
    const root = mkdtempSync(path.join(tmpdir(), "recovery-mode-diff-"));
    tempDirs.push(root);
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args],
        {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
    const commit = (files) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        writeFileSync(path.join(root, name), text);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "change");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    commit({ "bounded-contexts/a/schema.ts": "DROP TABLE before;\n" });
    const base = git("rev-parse", "HEAD");
    const release = commit({
      "bounded-contexts/a/schema.ts": "DROP TABLE before;\nDROP TABLE after;\n",
      "infrastructure/kärt/new.sql": "TRUNCATE jobs;\n++ b/other.ts\n",
      "infrastructure/raw.ts": "a\0b\nDROP TABLE raw;\n",
      "docs/notes.md": "DROP TABLE docs;\n",
    });
    expect(readAddedLines(base, release, { cwd: root })).toEqual([
      { filePath: "bounded-contexts/a/schema.ts", line: "DROP TABLE after;", lineNumber: 2 },
      { filePath: "infrastructure/kärt/new.sql", line: "TRUNCATE jobs;", lineNumber: 1 },
      { filePath: "infrastructure/kärt/new.sql", line: "++ b/other.ts", lineNumber: 2 },
      { filePath: "infrastructure/raw.ts", line: "a\0b", lineNumber: 1 },
      { filePath: "infrastructure/raw.ts", line: "DROP TABLE raw;", lineNumber: 2 },
    ]);

    expect(findCommitFilesNaming(release, "DROP TABLE after", { cwd: root })).toEqual(["bounded-contexts/a/schema.ts"]);
    expect(findCommitFilesNaming(release, "DROP TABLE", { cwd: root }).sort()).toEqual([
      "bounded-contexts/a/schema.ts",
      "infrastructure/raw.ts",
    ]);
    expect(findCommitFilesNaming(release, "no file holds this", { cwd: root })).toEqual([]);
    expect(() => findCommitFilesNaming("c".repeat(40), "DROP TABLE", { cwd: root })).toThrow();

    // Windows cannot create such a name, so the diff is given as git prints it.
    const quoted =
      'diff --git "a/x\\ty.ts" "b/x\\ty.ts"\n--- /dev/null\n+++ "b/x\\ty.ts"\n@@ -0,0 +1 @@\n+DROP TABLE a;\n';
    expect(() => readAddedLines(base, release, { exec: () => quoted })).toThrow("quoted name");
  });

  it("is given the base commit of the changed files by the release workflow", () => {
    const workflow = readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8");
    expect(workflow).toContain(
      '--base-commit "${{ steps.deployment_scope.outputs.release_base_commit }}" \\\n            --changed-files-file',
    );
  });

  it("supports manual hold only with an operator reason", () => {
    const result = classifyProductionRecoveryMode({
      releaseCommit: RELEASE_COMMIT,
      changedFilesJson: "[]",
      baseCommit: BASE_COMMIT,
      forceRestorePoint: true,
      recoveryReason: "launch desk requested hot restore point",
      checkedAt: "2026-07-01T12:00:00.000Z",
    });

    expect(result.passesRecoveryModeGate).toBe(true);
    expect(result.record.mode).toBe("manual-hold");
    expect(result.record.reason).toBe("launch desk requested hot restore point");
    expect(result.record.restorePointRequired).toBe(true);
  });

  it("rejects invalid changed file input and missing manual hold reason", () => {
    const result = classifyProductionRecoveryMode({
      releaseCommit: RELEASE_COMMIT,
      changedFilesJson: "{}",
      forceRestorePoint: true,
      recoveryReason: "",
      checkedAt: "2026-07-01T12:00:00.000Z",
    });

    expect(result.passesRecoveryModeGate).toBe(false);
    expect(result.record.result).toBe("failure");
    expect(result.record.errors).toEqual([
      "CHANGED_FILES_JSON must be a JSON array of file paths.",
      "RECOVERY_REASON is required when FORCE_RESTORE_POINT is true.",
    ]);
  });

  const tempDirs = [];

  function writeTempFile(name, contents) {
    const dir = mkdtempSync(path.join(tmpdir(), "recovery-mode-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, name);
    writeFileSync(filePath, contents, "utf8");
    return filePath;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("reads the changed-files list from a file so a huge release diff never rides the CLI argument limit", () => {
    // A cold-start production deploy diffs against a stale production branch and
    // can list thousands of files. Inlining that JSON as one CLI argument
    // exceeds the operating-system per-argument length limit; the file transport
    // handles it without truncation.
    const changedFiles = Array.from(
      { length: 6000 },
      (_, index) => `bounded-contexts/catalog/features/slice-${index}/read-model/queries-${index}.ts`,
    );
    changedFiles.push("infrastructure/digitalocean/platform/database.tf");
    const changedFilesJson = JSON.stringify(changedFiles);
    expect(changedFilesJson.length).toBeGreaterThan(256 * 1024);

    const filePath = writeTempFile("release-changed-files.json", `${changedFilesJson}\n`);
    const options = parseProductionRecoveryModeArgs([
      "--release-commit",
      RELEASE_COMMIT,
      "--base-commit",
      BASE_COMMIT,
      "--changed-files-file",
      filePath,
      "--checked-at",
      "2026-07-01T12:00:00.000Z",
    ]);

    expect(options.changedFilesJson).toBe(changedFilesJson);

    const result = classifyProductionRecoveryMode(options);
    expect(result.passesRecoveryModeGate).toBe(true);
    expect(result.record.changedFiles).toHaveLength(changedFiles.length);
    expect(result.record.mode).toBe("precreated-fork");
    expect(result.record.matchedRules[0]).toMatchObject({ ruleId: "production-database-topology" });
  });

  it("reads the release's own changes when the changed-files file is empty", () => {
    const filePath = writeTempFile("release-changed-files.json", "\n");
    const options = parseProductionRecoveryModeArgs([
      "--release-commit",
      RELEASE_COMMIT,
      "--base-commit",
      BASE_COMMIT,
      "--changed-files-file",
      filePath,
      "--checked-at",
      "2026-07-01T12:00:00.000Z",
    ]);

    expect(options.changedFilesJson).toBe("[]");
    const modeAfter = (addedLines) => {
      const result = classifyProductionRecoveryMode(options, { readAddedLines: () => addedLines });
      expect(result.passesRecoveryModeGate).toBe(true);
      return result.record.mode;
    };
    expect(modeAfter([])).toBe("pitr");
    expect(modeAfter([{ filePath: "bounded-contexts/orders/schema.ts", line: "DROP TABLE orders;" }])).toBe(
      "precreated-fork",
    );
  });

  it("prefers an explicit inline changed-files argument over the file", () => {
    const filePath = writeTempFile("release-changed-files.json", '["docs/ignored.md"]\n');
    const options = parseProductionRecoveryModeArgs([
      "--changed-files-json",
      '["docs/runbook.md"]',
      "--changed-files-file",
      filePath,
    ]);

    expect(options.changedFilesJson).toBe('["docs/runbook.md"]');
  });

  it("fails loudly when the changed-files file cannot be read", () => {
    expect(() =>
      parseProductionRecoveryModeArgs(["--changed-files-file", path.join(tmpdir(), "does-not-exist-recovery.json")]),
    ).toThrow(/Unable to read --changed-files-file/);
  });

  it("parses workflow inputs and environment fallbacks", () => {
    expect(
      parseProductionRecoveryModeArgs(["--force-restore-point", "true", "--recovery-reason", "operator hold"], {
        RELEASE_COMMIT,
        RELEASE_BASE_COMMIT: BASE_COMMIT,
        CHANGED_FILES_JSON: '["docs/runbook.md"]',
        GITHUB_OUTPUT: "out.txt",
      }),
    ).toMatchObject({
      releaseCommit: RELEASE_COMMIT,
      baseCommit: BASE_COMMIT,
      changedFilesJson: '["docs/runbook.md"]',
      forceRestorePoint: true,
      recoveryReason: "operator hold",
      githubOutputPath: "out.txt",
    });
  });
});

describe("production-recovery-mode and the tables events can rebuild", () => {
  const schema = "bounded-contexts/catalog/features/items/read-model/schema.ts";
  const tree = {
    "bounded-contexts/catalog/context.json": manifest(
      ["truncate-owned-tables", "catalog_item_pages", "catalog_item_facets", "catalog_item_shared"],
      ["replay-only", "catalog_items"],
      ["append-only-no-reset", "catalog_item_outbox"],
      ["generation-cutover", "catalog_item_generations"],
    ),
    // A slice can name a table of its context again. Any group that keeps its rows makes events unable to rebuild it.
    "bounded-contexts/catalog/features/items/metadata.json": manifest(["replay-only", "catalog_item_shared"]),
    "bounded-contexts/pricing/context.json": manifest(["truncate-owned-tables", "price_pages"]),
  };
  const fork = (tables) => ({
    mode: "precreated-fork",
    restorePointRequired: true,
    matchedRules: [{ ruleId: "stored-data-statement", tables }],
  });

  it("lists the tables of a context that every owning projection empties before it replays", () => {
    const source = {
      listFiles: (_commit, directory) => Object.keys(tree).filter((name) => name.startsWith(`${directory}/`)),
      readFile: (_commit, filePath) => tree[filePath],
    };
    expect([...readRebuildableTables(RELEASE_COMMIT, "catalog", source)]).toEqual([
      "catalog_item_pages",
      "catalog_item_facets",
    ]);
    expect([...readRebuildableTables(RELEASE_COMMIT, "pricing", source)]).toEqual(["price_pages"]);
    expect([...readRebuildableTables(RELEASE_COMMIT, "ordering", source)]).toEqual([]);
  });

  it("needs no fork for schema work on tables that a projection empties and refills from events", () => {
    const { record } = classify(
      {
        [schema]: [
          "ALTER TABLE catalog_item_pages DROP COLUMN note;",
          'DELETE FROM "catalog_item_pages";',
          "TRUNCATE TABLE ONLY public.catalog_item_facets, Catalog_Item_Pages RESTART IDENTITY;",
          "DROP TABLE IF EXISTS catalog_item_facets;",
          "update catalog_item_pages set title = ''",
          "ALTER TABLE IF EXISTS ONLY catalog_item_pages RENAME COLUMN a TO b;",
          '  "ALTER TABLE catalog_item_pages ALTER COLUMN title TYPE text",',
        ],
      },
      { tree },
    );
    expect(record).toMatchObject({
      mode: "pitr",
      restorePointRequired: false,
      matchedRules: [],
      rebuildableTables: [{ filePath: schema, tables: ["catalog_item_pages", "catalog_item_facets"] }],
    });
  });

  it.each([
    ["a table whose rows a rebuild keeps", schema, "ALTER TABLE catalog_items DROP COLUMN note;", ["catalog_items"]],
    ["an outbox", schema, "DELETE FROM catalog_item_outbox;", ["catalog_item_outbox"]],
    ["a table rebuilt by cutover", schema, "TRUNCATE catalog_item_generations;", ["catalog_item_generations"]],
    ["a table one group keeps", schema, "DROP TABLE catalog_item_shared;", ["catalog_item_shared"]],
    ["a table no projection owns", schema, "UPDATE catalog_operator_grants SET a = 1", ["catalog_operator_grants"]],
    ["one such table among others", schema, "TRUNCATE catalog_item_pages, catalog_items;", ["catalog_items"]],
    ["a table of another context", schema, "DROP TABLE price_pages;", ["price_pages"]],
    [
      "a context's table from shared code",
      "infrastructure/platform-runtime/control-plane.ts",
      "DROP TABLE catalog_item_pages;",
      ["catalog_item_pages"],
    ],
    ["a cascade", schema, "TRUNCATE catalog_item_pages CASCADE;", null],
    ["a cascade", schema, "DROP TABLE catalog_item_pages CASCADE;", null],
    ["a name put together in code", schema, "await db.query(`DELETE FROM ${PAGES}`);", null],
    ["a name put together in code", schema, 'await db.query("TRUNCATE " + pages);', null],
    ["a table named on another line", schema, "  DROP COLUMN note", null],
    ["a sequence", schema, "DROP SEQUENCE catalog_item_pages_id_seq;", null],
    ["a table named on the next line", schema, "  `DROP TABLE", null],
    [
      "a statement with a semicolon in a string",
      schema,
      "ALTER TABLE catalog_item_pages ADD COLUMN b text DEFAULT ';', DROP c",
      null,
    ],
    ["a second statement in one string", schema, '"TRUNCATE catalog_item_pages", "DROP TABLE catalog_items",', null],
  ])("requires a fork for %s: %s adds %s", (_case, filePath, line, tables) => {
    expect(classify({ [filePath]: [line] }, { tree }).record).toMatchObject(fork(tables));
  });

  it("requires a fork unless the commit in production and the release both empty the table on a rebuild", () => {
    const line = { [schema]: ["TRUNCATE catalog_item_pages;"] };
    const kept = { "bounded-contexts/catalog/context.json": manifest(["replay-only", "catalog_item_pages"]) };
    expect(classify(line, { tree }).record.mode).toBe("pitr");
    expect(classify(line, { tree, baseTree: kept }).record).toMatchObject(fork(["catalog_item_pages"]));
    expect(classify(line, { tree: kept, baseTree: tree }).record).toMatchObject(fork(["catalog_item_pages"]));
    expect(classify(line, { tree, baseTree: {} }).record).toMatchObject(fork(["catalog_item_pages"]));
  });

  it.each([
    ["is not JSON", "{"],
    ["cannot be read", new Error("fatal: bad object")],
    ["lists no groups", JSON.stringify({ projectionGroups: {} })],
    ["has a group without tables", JSON.stringify({ projectionGroups: [{ resetStrategy: "truncate-owned-tables" }] })],
  ])("requires a fork when a projection manifest of the context %s", (_case, broken) => {
    const brokenTree = { ...tree, "bounded-contexts/catalog/features/other/metadata.json": broken };
    expect(classify({ [schema]: ["TRUNCATE catalog_item_pages;"] }, { tree: brokenTree }).record).toMatchObject(
      fork(["catalog_item_pages"]),
    );
  });

  it("finds the table of a statement that names it on an earlier line, and only within that statement", () => {
    const text = [
      "export const statements = [",
      "  `ALTER TABLE catalog_item_pages",
      "     DROP COLUMN IF EXISTS note,",
      "     ALTER COLUMN title TYPE text`,",
      "  `ALTER TABLE catalog_item_pages ADD COLUMN x text;",
      "     DROP COLUMN y`,",
      '  "ALTER TABLE catalog_item_pages ADD COLUMN z text",',
      '  "DROP COLUMN z",',
      "  `ALTER TABLE catalog_items",
      "     DROP COLUMN w`,",
      "];",
    ].join("\n");
    const release = { ...tree, [schema]: text };
    expect(classify({ [schema]: addedAt(text, 3, 4) }, { tree: release }).record).toMatchObject({
      mode: "pitr",
      rebuildableTables: [{ filePath: schema, tables: ["catalog_item_pages"] }],
    });
    // A statement that ended, a string that ended, and a table that is not rebuilt.
    expect(classify({ [schema]: addedAt(text, 6) }, { tree: release }).record).toMatchObject(fork(null));
    expect(classify({ [schema]: addedAt(text, 8) }, { tree: release }).record).toMatchObject(fork(null));
    expect(classify({ [schema]: addedAt(text, 10) }, { tree: release }).record).toMatchObject(fork(["catalog_items"]));
    // Without the line's place in the file, or without the file, the earlier line cannot be found.
    expect(classify({ [schema]: ["     DROP COLUMN IF EXISTS note,"] }, { tree: release }).record).toMatchObject(
      fork(null),
    );
    expect(
      classify({ [schema]: addedAt(text, 3) }, { tree: { ...tree, [schema]: new Error("fatal: bad object") } }).record,
    ).toMatchObject(fork(null));
  });

  it("reads a row rewrite as schema work inside a migration, whatever the file is called", () => {
    const store = "bounded-contexts/channels/features/photos/read-model/store.ts";
    const lines = [
      "export const photoMigrations = [",
      "  {",
      '    migrationId: "20270101_photo_backfill",',
      '    description: "Backfill.",',
      "    statements: [",
      "      `UPDATE channel_photos",
      "          SET state = 'ready'`,",
      '      "DELETE FROM channel_photo_drafts",',
      "    ],",
      "  },",
      "];",
      "export async function forgetPhotos(db) {",
      "  await db.query(`DELETE FROM channel_photos WHERE asked_at < $1`, [cutoff]);",
      "}",
    ];
    const text = lines.join("\n");
    const inRelease = (fileText, ...lineNumbers) =>
      classify({ [store]: addedAt(text, ...lineNumbers) }, { tree: { [store]: fileText } }).record;

    expect(inRelease(text, 13)).toMatchObject({ mode: "pitr", matchedRules: [] });
    expect(inRelease(text, 6)).toMatchObject(fork(["channel_photos"]));
    expect(inRelease(text, 8)).toMatchObject(fork(["channel_photo_drafts"]));
    // Where the migration ends is unknown: its braces do not close, or the file cannot be read.
    expect(inRelease(lines.toSpliced(9, 1, "  ,").join("\n"), 13)).toMatchObject(fork(["channel_photos"]));
    expect(inRelease(new Error("fatal: bad object"), 13)).toMatchObject(fork(["channel_photos"]));
    // The line's place in a file that declares a migration is unknown.
    expect(classify({ [store]: [lines[12]] }, { tree: { [store]: text } }).record).toMatchObject(
      fork(["channel_photos"]),
    );
  });

  it("needs no fork for statements that run only in an empty database", () => {
    const files = {
      "bounded-contexts/catalog/support/authoring-support/schema.ts": [
        '      emptyDatabaseStatements: ["DELETE FROM catalog_operator_session_grants"],',
      ],
      "infrastructure/bounded-context-runtime/native-schema-bootstrap/src/schema.rs": [
        '{ "id": "b", "description": "Data.", "statements": [], "whenEmpty": ["DELETE FROM cards"] },',
      ],
    };
    expect(classify(files).record).toMatchObject({ mode: "pitr", matchedRules: [] });
    // Only the list itself is left out, and only when the line holds all of it.
    expect(
      classify({ [schema]: ['{ statements: ["DROP TABLE grants"], emptyDatabaseStatements: ["DELETE FROM a"] },'] })
        .record,
    ).toMatchObject(fork(["grants"]));
    expect(
      classify({ [schema]: ["      emptyDatabaseStatements: [", '        "DELETE FROM grants",'] }).record,
    ).toMatchObject(fork(["grants"]));
  });

  it("takes a data step where a migration defines one, not where code mentions it", () => {
    const contract = "contracts/bounded-context-module/index.ts";
    expect(
      classify({
        [contract]: [
          "   * What leaves an empty database as `dataStep` would: the same schema and the same rows.",
          "  readonly dataStep?: (db: BcSchemaMigrationClient) => Promise<void>;",
          "  const { migrationId: id, description, dataStep, emptyDatabaseStatements: whenEmpty } = migration;",
          "  if (dataStep && !whenEmpty) throw new Error(id);",
          "  await migration.dataStep(client);",
        ],
      }).record,
    ).toMatchObject({ mode: "pitr", matchedRules: [] });
    for (const line of ["  dataStep: indexOrderSetsByDigest,", "    async dataStep(db) {", "  dataStep(db) {"]) {
      expect(classify({ [schema]: [line] }).record).toMatchObject(fork(null));
    }
  });

  it("relies on point-in-time recovery for code that reads or appends events, and forks for their tables", () => {
    expect(
      classify({
        "infrastructure/event-core-postgres/event-store.ts": ["const position = rows[0].global_position;"],
        "infrastructure/event-core-postgres/native-event-store/src/store.rs": [
          '"INSERT INTO event_store_events (stream_id, payload) VALUES ($1, $2)"',
        ],
        "infrastructure/event-core-postgres/native-event-store/src/pool.rs": ["let size = 4;"],
        "infrastructure/event-core-postgres/owner-stream-reservation.ts": [
          '"UPDATE event_owner_stream_reservations SET status = $2 WHERE reservation_id = $1"',
        ],
        "bounded-contexts/ordering/domain/order-upcaster.ts": ["return { ...event, schemaVersion: 2 };"],
      }).record,
    ).toMatchObject({ mode: "pitr", matchedRules: [] });

    const eventSchema = "infrastructure/event-core-postgres/schema.ts";
    for (const line of [
      "ALTER TABLE event_store_events ALTER COLUMN payload TYPE jsonb;",
      '"CREATE TABLE IF NOT EXISTS event_store_streams (\\n  stream_id text PRIMARY KEY\\n);\\nALTER TABLE event_store_events\\n  DROP COLUMN trace_id;\\n"',
      "UPDATE event_store_events SET metadata = '{}'",
    ]) {
      expect(classify({ [eventSchema]: [line] }, { tree }).record).toMatchObject(fork(["event_store_events"]));
    }
  });

  it("requires a fork for code in any file that deletes or rewrites events, and none for moving a stream's head", () => {
    const store = "infrastructure/event-core-postgres/event-store.ts";
    const reset = "bounded-contexts/catalog/features/source-observations/api/promotion/reset.ts";
    for (const [filePath, line, table] of [
      [store, "await db.query(`DELETE FROM event_store_events WHERE stream_id = $1`, [id]);", "event_store_events"],
      [store, 'const FIX: &str = "update only public.event_store_events set payload = $2";', "event_store_events"],
      [
        reset,
        'await deleteRows(client, "DELETE FROM event_store_streams WHERE stream_id LIKE $1");',
        "event_store_streams",
      ],
    ]) {
      expect(classify({ [filePath]: [line] }, { tree }).record).toMatchObject(fork([table]));
    }
    expect(
      classify({
        [store]: [
          "UPDATE event_store_streams SET current_version = $2 WHERE stream_id = $1",
          "INSERT INTO event_store_events (stream_id) VALUES ($1)",
          "DELETE FROM event_store_events_outbox WHERE id = $1",
        ],
      }).record,
    ).toMatchObject({ mode: "pitr", matchedRules: [] });
  });
  it("requires a fork for a destructive change to every table of this repository that events cannot rebuild", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--", "bounded-contexts", "infrastructure"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
    const texts = new Map();
    const source = {
      listFiles: (_commit, directory) => files.filter((name) => name.startsWith(`${directory}/`)),
      readFile: (_commit, filePath) => {
        if (!texts.has(filePath)) texts.set(filePath, readFileSync(path.join(repoRoot, filePath), "utf8"));
        return texts.get(filePath);
      },
    };
    const rebuildable = new Map();
    const unexpected = [];
    const modes = { pitr: 0, "precreated-fork": 0 };
    for (const filePath of files) {
      if (!/\.(?:rs|sql|ts)$/.test(filePath) || isTestOnlyOrDocumentationFile(filePath)) continue;
      const context = /^bounded-contexts\/([^/]+)\//.exec(filePath)?.[1];
      if (context && !rebuildable.has(context))
        rebuildable.set(context, readRebuildableTables("HEAD", context, source));
      const created = source
        .readFile("HEAD", filePath)
        .matchAll(/\bCREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)\b/g);
      for (const table of new Set([...created].map((match) => match[1]))) {
        const { record } = classifyProductionRecoveryMode(
          {
            releaseCommit: RELEASE_COMMIT,
            baseCommit: BASE_COMMIT,
            changedFilesJson: JSON.stringify([filePath]),
            forceRestorePoint: false,
            recoveryReason: "",
            checkedAt: "2026-07-01T12:00:00.000Z",
          },
          { readAddedLines: () => [{ filePath, line: `ALTER TABLE ${table} DROP COLUMN gone;` }], ...source },
        );
        const expected = context && rebuildable.get(context).has(table) ? "pitr" : "precreated-fork";
        modes[record.mode] += 1;
        if (record.mode !== expected) unexpected.push(`${filePath}: ${table} is ${record.mode}`);
      }
    }
    expect(unexpected).toEqual([]);
    // Both answers occur, so neither the manifests nor the statements went unread.
    expect(modes.pitr).toBeGreaterThan(20);
    expect(modes["precreated-fork"]).toBeGreaterThan(200);
    expect(rebuildable.get("catalog").size).toBeGreaterThan(0);
  });
});

describe("production-recovery-mode and test helpers kept beside the code", () => {
  const helper = "bounded-contexts/catalog/features/batches/api/batch-parity.test-support.ts";
  const other = "bounded-contexts/catalog/features/batches/api/batch-fixtures-test-support.ts";
  const test = "bounded-contexts/catalog/features/batches/api/batch-parity.db.test.ts";
  const runtime = "bounded-contexts/catalog/features/batches/api/routes.ts";
  const added = { [helper]: ["await db.query(`DROP TABLE aside_${table}`);"] };
  const names = (name) => `import { seed } from "./${name}";`;
  const tested = {
    [test]: names("batch-parity.test-support"),
    "bounded-contexts/catalog/AGENTS.md": "batch-parity.test-support",
  };

  it("needs no fork for a test helper that only tests, documents and other such helpers name", () => {
    for (const tree of [
      {},
      tested,
      // Helpers that name each other, and a test that names one of them.
      { ...tested, [other]: names("batch-parity.test-support"), [helper]: names("batch-fixtures-test-support") },
    ]) {
      expect(classify(added, { tree }).record).toMatchObject({
        mode: "pitr",
        matchedRules: [],
        testSupportFiles: [helper],
      });
    }
  });

  it.each([
    ["deployed code names it", { ...tested, [runtime]: names("batch-parity.test-support") }],
    [
      "a package exports it",
      { "bounded-contexts/catalog/package.json": '"./test-support": "./batch-parity.test-support.ts"' },
    ],
    [
      "deployed code names a helper that names it",
      { [other]: names("batch-parity.test-support"), [runtime]: names("batch-fixtures-test-support") },
    ],
    ["the search fails", { ...tested, searchFails: true }],
  ])("requires a fork for a test helper when %s", (_case, tree) => {
    expect(classify(added, { tree }).record).toMatchObject({
      mode: "precreated-fork",
      matchedRules: [{ filePath: helper, ruleId: "stored-data-statement", tables: null }],
      testSupportFiles: [],
    });
  });

  it("asks who names a file only when it is named as a test helper and adds such a statement", () => {
    const tree = { searchFails: true };
    expect(classify({ [helper]: ["const a = 1;"], [runtime]: ["const b = 2;"] }, { tree }).record.mode).toBe("pitr");
    expect(
      classify({ [runtime]: ["await db.query(`DROP TABLE aside_${table}`);"] }, { tree: {} }).record,
    ).toMatchObject({
      mode: "precreated-fork",
      matchedRules: [{ filePath: runtime }],
    });
  });
});
