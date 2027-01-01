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
} from "./production-recovery-mode.mjs";

const RELEASE_COMMIT = "a".repeat(40);
const BASE_COMMIT = "b".repeat(40);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// Classifies a release that changed these files by adding these lines to them. `tree` holds the files of the release.
// A file that is not listed is empty.
function classify(added, { tree = {}, ...options } = {}) {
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
      readFile: (_commit, filePath) => {
        const text = tree[filePath] ?? "";
        if (text instanceof Error) throw text;
        return text;
      },
      findFilesNaming: (_commit, words) => {
        if (tree.searchFails) throw new Error("fatal: bad object");
        return Object.entries(tree)
          .filter(([, text]) => typeof text === "string" && text.includes(words))
          .map(([name]) => name);
      },
    },
  );
}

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

describe("production-recovery-mode and schema work", () => {
  const schema = "bounded-contexts/catalog/features/items/read-model/schema.ts";
  const fork = {
    mode: "precreated-fork",
    restorePointRequired: true,
    matchedRules: [{ ruleId: "stored-data-statement" }],
  };

  it.each([
    ["a table a projection refills from events", schema, "TRUNCATE catalog_item_pages;"],
    ["a table a projection refills from events", schema, 'DELETE FROM "catalog_item_pages";'],
    ["a table a projection refills from events", schema, "DROP TABLE IF EXISTS catalog_item_facets;"],
    ["a cascade", schema, "TRUNCATE TABLE ONLY public.catalog_item_pages RESTART IDENTITY CASCADE;"],
    ["a name put together in code", schema, "await db.query(`DELETE FROM ${PAGES}`);"],
    ["a table named on another line", schema, "  DROP COLUMN note"],
    ["a sequence", "infrastructure/platform-runtime/control-plane.ts", "DROP SEQUENCE catalog_item_pages_id_seq;"],
    [
      "a script with its line ends written out",
      "infrastructure/event-core-postgres/schema.ts",
      '"CREATE TABLE IF NOT EXISTS event_store_streams (\\n  stream_id text PRIMARY KEY\\n);\\nDROP TABLE old_events;\\n"',
    ],
  ])("requires a fork for %s: %s adds %s", (_case, filePath, line) => {
    expect(classify({ [filePath]: [line] }).record).toMatchObject(fork);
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
    expect(inRelease(text, 6)).toMatchObject(fork);
    expect(inRelease(text, 8)).toMatchObject(fork);
    // Where the migration ends is unknown: its braces do not close, or the file cannot be read.
    expect(inRelease(lines.toSpliced(9, 1, "  ,").join("\n"), 13)).toMatchObject(fork);
    expect(inRelease(new Error("fatal: bad object"), 13)).toMatchObject(fork);
    // The line's place in a file that declares a migration is unknown.
    expect(classify({ [store]: [lines[12]] }, { tree: { [store]: text } }).record).toMatchObject(fork);
  });

  it("finds every migration this repository declares outside a schema file, and only the migration", () => {
    const files = execFileSync(
      "git",
      ["grep", "-l", "-z", "migrationId", "--", "bounded-contexts", "contracts", "deployables", "infrastructure"],
      { cwd: repoRoot, encoding: "utf8" },
    )
      .split("\0")
      .filter((name) => /\.(?:js|mjs|rs|sql|ts)$/.test(name) && !isTestOnlyOrDocumentationFile(name))
      .filter(
        (name) => !/schema|migration/i.test(name.slice(name.lastIndexOf("/") + 1)) && !name.includes("/migration"),
      );
    const unexpected = [];
    for (const filePath of files) {
      const text = readFileSync(path.join(repoRoot, filePath), "utf8");
      const modeAt = (lineNumber) =>
        classify({ [filePath]: [{ line: "DELETE FROM some_rows", lineNumber }] }, { tree: { [filePath]: text } }).record
          .mode;
      // Every file opens with imports or a comment, outside any migration.
      if (modeAt(1) !== "pitr") unexpected.push(`${filePath}: line 1 is read as a migration`);
      text.split("\n").forEach((line, index) => {
        if (/\bmigrationId\b/.test(line) && modeAt(index + 1) !== "precreated-fork")
          unexpected.push(`${filePath}:${index + 1} is not read as a migration`);
      });
    }
    expect(unexpected).toEqual([]);
    expect(files.length).toBeGreaterThan(15);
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
    ).toMatchObject(fork);
    expect(
      classify({ [schema]: ["      emptyDatabaseStatements: [", '        "DELETE FROM grants",'] }).record,
    ).toMatchObject(fork);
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
      expect(classify({ [schema]: [line] }).record).toMatchObject(fork);
    }
  });

  it("relies on point-in-time recovery for code that reads or appends events, whatever its file is called", () => {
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
        "infrastructure/event-core-postgres/schema.ts": ["CREATE INDEX IF NOT EXISTS events_by_type ON events (type);"],
        "bounded-contexts/ordering/domain/order-upcaster.ts": ["return { ...event, schemaVersion: 2 };"],
        // Moving a stream's head and appending are what ordinary code does to events.
        "bounded-contexts/ordering/features/orders/api/append.ts": [
          "UPDATE event_store_streams SET current_version = $2 WHERE stream_id = $1",
          "INSERT INTO event_store_events (stream_id) VALUES ($1)",
          "DELETE FROM event_store_events_outbox WHERE id = $1",
        ],
      }).record,
    ).toMatchObject({ mode: "pitr", matchedRules: [] });
  });

  it.each([
    [
      "infrastructure/event-core-postgres/event-store.ts",
      "await db.query(`DELETE FROM event_store_events WHERE stream_id = $1`, [id]);",
    ],
    [
      "infrastructure/event-core-postgres/native-event-store/src/store.rs",
      'const FIX: &str = "update only public.event_store_events set payload = $2";',
    ],
    [
      "bounded-contexts/catalog/features/source-observations/api/promotion/reset.ts",
      'await deleteRows(client, "DELETE FROM event_store_streams WHERE stream_id LIKE $1");',
    ],
    ["infrastructure/event-core-postgres/schema.ts", "ALTER TABLE event_store_events ALTER COLUMN payload TYPE jsonb;"],
  ])("requires a fork when %s deletes or rewrites events: %s", (filePath, line) => {
    expect(classify({ [filePath]: [line] }).record).toMatchObject(fork);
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
      matchedRules: [{ filePath: helper, ruleId: "stored-data-statement" }],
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
