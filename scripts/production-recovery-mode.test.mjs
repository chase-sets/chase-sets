import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PRODUCTION_RECOVERY_MODE_VERSION,
  classifyProductionRecoveryMode,
  findCommitFilesNaming,
  parseProductionRecoveryModeArgs,
  readChangedFiles,
} from "./production-recovery-mode.mjs";

const RELEASE_COMMIT = "a".repeat(40);
const BASE_COMMIT = "b".repeat(40);

// Classifies a release that changed these files. A file is given as the lines of a file the release brought, or as
// its text in the commit production runs (`base`) and in the release (`release`). `tree` holds the files of the
// release that a search can find.
function classify(files, { tree = {}, ...options } = {}) {
  return classifyProductionRecoveryMode(
    {
      releaseCommit: RELEASE_COMMIT,
      baseCommit: BASE_COMMIT,
      changedFilesJson: JSON.stringify(Object.keys(files)),
      forceRestorePoint: false,
      recoveryReason: "",
      checkedAt: "2026-07-01T12:00:00.000Z",
      ...options,
    },
    {
      readChangedFiles: () =>
        Object.entries(files).map(([filePath, change]) =>
          Array.isArray(change)
            ? { filePath, baseText: null, releaseText: change.join("\n") }
            : { filePath, baseText: change.base ?? null, releaseText: change.release ?? null },
        ),
      findFilesNaming: (_commit, words) => {
        if (tree.searchFails) throw new Error("fatal: bad object");
        return Object.entries(tree)
          .filter(([, text]) => typeof text === "string" && text.includes(words))
          .map(([name]) => name);
      },
    },
  );
}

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

  it("reads the files a release changed since it left the base, each with its text before and after", () => {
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
        if (text === null) rmSync(path.join(root, name));
        else writeFileSync(path.join(root, name), text);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "change");
      return git("rev-parse", "HEAD");
    };
    const eventStore = "infrastructure/event-core-postgres/event-store.ts";
    const forget = "await db.query(\n  `DELETE FROM ${eventsTable}\n    WHERE stream_id = $1`,\n  [streamId],\n);\n";
    git("init", "-q");
    const left = commit({
      "bounded-contexts/a/schema.ts": "DROP TABLE before;\n",
      "bounded-contexts/a/gone.ts": "const a = 1;\n",
      "bounded-contexts/a/same.ts": "const b = 2;\n",
      [eventStore]: forget,
    });
    // Production runs a commit that the release does not hold. What that commit changed is not the release's doing.
    const base = commit({ "bounded-contexts/a/same.ts": "DROP TABLE production_only;\n" });
    git("checkout", "-q", "--detach", left);
    const release = commit({
      "bounded-contexts/a/schema.ts": "DROP TABLE before;\nDROP TABLE after;\n",
      "bounded-contexts/a/gone.ts": null,
      "infrastructure/kärt/new.sql": "TRUNCATE jobs;\n",
      "infrastructure/raw.ts": "a\0b\nDROP TABLE raw;\n",
      "docs/notes.md": "DROP TABLE docs;\n",
      "deployables/app/page.tsx": "DROP TABLE page;\n",
    });
    expect(readChangedFiles(base, release, { cwd: root })).toEqual([
      { filePath: "bounded-contexts/a/gone.ts", baseText: "const a = 1;\n", releaseText: null },
      {
        filePath: "bounded-contexts/a/schema.ts",
        baseText: "DROP TABLE before;\n",
        releaseText: "DROP TABLE before;\nDROP TABLE after;\n",
      },
      { filePath: "infrastructure/kärt/new.sql", baseText: null, releaseText: "TRUNCATE jobs;\n" },
      { filePath: "infrastructure/raw.ts", baseText: null, releaseText: "a\0b\nDROP TABLE raw;\n" },
    ]);
    expect(readChangedFiles(release, release, { cwd: root })).toEqual([]);

    // The same release, read from its commits and judged: taking the condition away from an event delete.
    const from = { readChangedFiles: (...commits) => readChangedFiles(...commits, { cwd: root }) };
    const judge = (releaseCommit) =>
      classifyProductionRecoveryMode(
        {
          releaseCommit,
          baseCommit: release,
          changedFilesJson: JSON.stringify([eventStore]),
          forceRestorePoint: false,
          recoveryReason: "",
          checkedAt: "2026-07-01T12:00:00.000Z",
        },
        from,
      ).record;
    expect(judge(commit({ [eventStore]: `${forget}export const PAGE = 100;\n` }))).toMatchObject({ mode: "pitr" });
    expect(judge(commit({ [eventStore]: forget.replace("\n    WHERE stream_id = $1", "") }))).toMatchObject({
      mode: "precreated-fork",
      matchedRules: [
        { filePath: eventStore, statement: "await db.query( `DELETE FROM ${eventsTable}`, [streamId], )" },
      ],
    });

    expect(findCommitFilesNaming(release, "DROP TABLE after", { cwd: root })).toEqual(["bounded-contexts/a/schema.ts"]);
    // A search for who names a file looks at every kind of file in the deployed directories.
    expect(findCommitFilesNaming(release, "DROP TABLE", { cwd: root }).sort()).toEqual([
      "bounded-contexts/a/schema.ts",
      "deployables/app/page.tsx",
      "infrastructure/raw.ts",
    ]);
    expect(findCommitFilesNaming(release, "no file holds this", { cwd: root })).toEqual([]);
    expect(() => findCommitFilesNaming("c".repeat(40), "DROP TABLE", { cwd: root })).toThrow();
  });

  it("refuses an answer from git that does not hold every text it asked for", () => {
    const answers = (names, texts) => (_git, args) => {
      if (args.includes("merge-base")) return `${BASE_COMMIT}\n`;
      return args.includes("diff") ? names : Buffer.from(texts);
    };
    const read = (names, texts) => readChangedFiles(BASE_COMMIT, RELEASE_COMMIT, { exec: answers(names, texts) });
    const blob = `${"d".repeat(40)} blob 4\nabc\n\n`;
    const missing = `${BASE_COMMIT}:a.ts missing\n`;
    expect(read("a.ts\0", missing + blob)).toEqual([{ filePath: "a.ts", baseText: null, releaseText: "abc\n" }]);
    expect(() => read("a.ts\0", missing)).toThrow("git did not return");
    expect(() => read("a.ts\0", `${missing}${"d".repeat(40)} commit 4\nabc\n\n`)).toThrow("git did not return");
    expect(() => read("a.ts\0", `${missing}${"d".repeat(40)} blob 9\nabc\n\n`)).toThrow("git did not return");
    expect(() => read("a.ts\0", `${missing}${blob}${blob}`)).toThrow("git did not return");
    // Windows cannot create such a name, so git's answer is given as it would print it.
    expect(() => read("a\nb.ts\0", missing + blob)).toThrow("line end");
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
    const modeAfter = (changedFiles) => {
      const result = classifyProductionRecoveryMode(options, { readChangedFiles: () => changedFiles });
      expect(result.passesRecoveryModeGate).toBe(true);
      return result.record.mode;
    };
    expect(modeAfter([])).toBe("pitr");
    expect(
      modeAfter([{ filePath: "bounded-contexts/orders/schema.ts", baseText: null, releaseText: "DROP TABLE orders;" }]),
    ).toBe("precreated-fork");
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

describe("production-recovery-mode and whole statements", () => {
  const schema = "bounded-contexts/catalog/features/items/read-model/schema.ts";
  const eventStore = "infrastructure/event-core-postgres/event-store.ts";
  const eventSchema = "infrastructure/event-core-postgres/schema.ts";
  const reset = "bounded-contexts/catalog/features/source-observations/api/promotion/reset.ts";
  const fork = {
    mode: "precreated-fork",
    restorePointRequired: true,
    matchedRules: [{ ruleId: "stored-data-statement" }],
  };
  const pitr = { mode: "pitr", restorePointRequired: false, matchedRules: [] };

  it.each([
    ["a table a projection refills from events", schema, "TRUNCATE catalog_item_pages;"],
    ["a table a projection refills from events", schema, 'DELETE FROM "catalog_item_pages";'],
    ["a cascade", schema, "TRUNCATE TABLE ONLY public.catalog_item_pages RESTART IDENTITY CASCADE;"],
    ["a name put together in code", schema, "await db.query(`DELETE FROM ${PAGES}`);"],
    ["a column dropped on a line of its own", schema, "ALTER TABLE catalog_items", "  DROP COLUMN note;"],
    [
      "a column dropped without the word COLUMN, lines below its table",
      schema,
      "ALTER TABLE catalog_items",
      "  ADD COLUMN IF NOT EXISTS remark text,",
      "  DROP note;",
    ],
    ["a sequence", "infrastructure/platform-runtime/control-plane.ts", "DROP SEQUENCE catalog_item_pages_id_seq;"],
    [
      "a table named on the next line",
      "infrastructure/platform-runtime/control-plane.ts",
      "await db.query(`DROP TABLE",
      "  ${name}`);",
    ],
    [
      "a script with its line ends written out",
      eventSchema,
      '"CREATE TABLE IF NOT EXISTS event_store_streams (\\n  stream_id text PRIMARY KEY\\n);\\nDROP TABLE old_events;\\n"',
    ],
    [
      "a statement carried over a line end that a backslash hides",
      "infrastructure/platform-runtime/jobs/src/store.rs",
      'const CLEAR: &str = "TRUNCATE \\',
      '    jobs";',
    ],
  ])("requires a fork for %s: %s adds %s", (_case, filePath, ...lines) => {
    expect(classify({ [filePath]: lines }).record).toMatchObject(fork);
  });

  it("records the statement that asked for the fork", () => {
    expect(classify({ [schema]: ["ALTER TABLE catalog_items", "  DROP COLUMN note;"] }).record.matchedRules).toEqual([
      {
        filePath: schema,
        ruleId: "stored-data-statement",
        reason: "A statement that drops, rewrites or renames stored data was added or changed.",
        statement: "ALTER TABLE catalog_items DROP COLUMN note",
      },
    ]);
  });

  it("judges a row rewrite in schema work by its whole statement, so a condition taken away counts", () => {
    const before = [
      "export const priceSchemaSql = `",
      "CREATE TABLE IF NOT EXISTS prices (id text PRIMARY KEY, cents bigint);",
      "UPDATE prices",
      "  SET cents = 0",
      "  WHERE currency = 'XXX';",
      "`;",
    ].join("\n");
    const change = (release) => classify({ [schema]: { base: before, release } }).record;

    expect(change(before.replace("\n  WHERE currency = 'XXX'", ""))).toMatchObject(fork);
    expect(change(before.replace("'XXX'", "'YYY'"))).toMatchObject(fork);
    // The same statement a second time.
    expect(change(before.replace("`;", "UPDATE prices SET cents = 0 WHERE currency = 'XXX';\n`;"))).toMatchObject(fork);
    // Laid out differently: nothing here can tell a space that means nothing from one that does.
    expect(change(before.replace("  SET cents", "      SET cents"))).toMatchObject(fork);
    // Left alone, saved with other line ends, and joined by a statement that adds an index.
    expect(change(before)).toMatchObject(pitr);
    expect(change(before.replaceAll("\n", "\r\n"))).toMatchObject(pitr);
    expect(
      change(before.replace("`;", "CREATE INDEX IF NOT EXISTS prices_by_cents ON prices (cents);\n`;")),
    ).toMatchObject(pitr);
  });

  it("compares a statement by its exact text, so a space or line end that changes its meaning counts", () => {
    const change = (base, release) => classify({ [schema]: { base, release } }).record;
    const sql = (...lines) => ["export const priceSchemaSql = `", ...lines, "`;"].join("\n");

    // A line end moved behind a comment takes the condition into the comment.
    expect(
      change(
        sql("DELETE FROM prices -- the retired currency", "  WHERE currency = 'XXX';"),
        sql("DELETE FROM prices -- the retired currency WHERE currency = 'XXX';"),
      ),
    ).toMatchObject(fork);
    // Spaces inside a quoted value.
    expect(
      change(sql("DELETE FROM prices WHERE label = 'a b';"), sql("DELETE FROM prices WHERE label = 'a  b';")),
    ).toMatchObject(fork);
    // A tab written out for a space inside a quoted value.
    expect(
      change(
        "const SQL = \"DELETE FROM prices WHERE label = 'a b'\";",
        "const SQL = \"DELETE FROM prices WHERE label = 'a\\tb'\";",
      ),
    ).toMatchObject(fork);
    // A backslash that joins two lines, where a line end stood that closed a comment.
    expect(
      change(
        "const SQL = `DELETE FROM prices -- retired\n  WHERE currency = 'XXX'`;",
        "const SQL = `DELETE FROM prices -- retired\\\n  WHERE currency = 'XXX'`;",
      ),
    ).toMatchObject(fork);
  });

  it("does not take a backslash for what a string would make of it when it compares two texts", () => {
    const change = (filePath, base, release) => classify({ [filePath]: { base, release } }).record;
    const sqlFile = "infrastructure/event-core-postgres/schema.sql";
    const rust = "infrastructure/platform-runtime/jobs/src/schema.rs";

    // A backslash at the end of a comment joins no lines in SQL or in a raw string: the condition below it holds.
    const kept = "DELETE FROM prices -- retired \\\n  WHERE currency = 'XXX';";
    const gone = "DELETE FROM prices -- retired   WHERE currency = 'XXX';";
    expect(change(sqlFile, `${kept}\n`, `${gone}\n`)).toMatchObject(fork);
    expect(change(rust, `const FIX: &str = r"${kept}";`, `const FIX: &str = r"${gone}";`)).toMatchObject(fork);
    // A written-out carriage return for a written-out line end.
    expect(
      change(
        schema,
        "const SQL = \"DELETE FROM prices -- retired\\n  WHERE currency = 'XXX'\";",
        "const SQL = \"DELETE FROM prices -- retired\\r  WHERE currency = 'XXX'\";",
      ),
    ).toMatchObject(fork);
    // A backslash and an n, which a raw string keeps as they are, for the line end that closed the comment.
    expect(
      change(
        rust,
        "const FIX: &str = r\"DELETE FROM prices -- retired\n  WHERE currency = 'XXX'\";",
        "const FIX: &str = r\"DELETE FROM prices -- retired\\n  WHERE currency = 'XXX'\";",
      ),
    ).toMatchObject(fork);
    // Keywords are still found in both readings of a backslash.
    expect(change(rust, null, 'const CLEAR: &str = "TRUNCATE \\\n    jobs";')).toMatchObject(fork);
    expect(change(rust, null, 'const CLEAR: &str = "TRUN\\\nCATE jobs";')).toMatchObject(fork);
    expect(change(sqlFile, null, "DROP\\nTABLE old_events;\n")).toMatchObject(fork);
  });

  it("does not see statements that only change places", () => {
    const before = [
      "export const priceSchemaSql = `",
      "INSERT INTO retired_prices SELECT * FROM prices WHERE currency = 'XXX';",
      "DELETE FROM prices WHERE currency = 'XXX';",
      "`;",
    ].join("\n");
    const lines = before.split("\n");
    const moved = [lines[0], lines[2], lines[1], lines[3]].join("\n");
    // A known limit: the runbook names it, and point-in-time recovery covers such a release.
    expect(classify({ [schema]: { base: before, release: moved } }).record).toMatchObject(pitr);
  });

  it.each([
    ["MERGE INTO prices p USING incoming i ON p.id = i.id", "WHEN MATCHED THEN UPDATE SET cents = i.cents;"],
    ["merge into prices p using incoming i on p.id = i.id", "when matched then delete;"],
  ])("requires a fork for a merge in schema work that rewrites or deletes rows: %s %s", (...lines) => {
    expect(classify({ [schema]: lines }).record).toMatchObject(fork);
  });

  it("needs no fork for a merge that only adds rows, or for one outside schema work", () => {
    const adds = ["MERGE INTO prices p USING incoming i ON p.id = i.id", "WHEN NOT MATCHED THEN INSERT VALUES (i.id);"];
    expect(classify({ [schema]: adds }).record).toMatchObject(pitr);
    expect(
      classify({ [reset]: ["MERGE INTO prices p USING incoming i ON p.id = i.id WHEN MATCHED THEN DELETE;"] }).record,
    ).toMatchObject(pitr);
  });

  it("reads every row rewrite in a file that declares a migration as schema work", () => {
    const store = "bounded-contexts/channels/features/photos/read-model/store.ts";
    const text = [
      "export const photoMigrations = [",
      "  {",
      '    migrationId: "20270101_photo_backfill",',
      "    statements: [",
      "      `UPDATE channel_photos SET note = regexp_replace(note, '[^}]', '')`,",
      "    ],",
      "  },",
      "];",
      "export async function forgetPhotos(db) {",
      "  await db.query(`DELETE FROM channel_photos WHERE asked_at < $1`, [cutoff]);",
      "}",
    ].join("\n");
    const change = (base, release) => classify({ [store]: { base, release } }).record;

    // A statement that follows one whose text holds a closing brace.
    expect(
      change(text, text.replace("    ],", "      `UPDATE channel_photos SET state = 'ready'`,\n    ],")),
    ).toMatchObject(fork);
    // A statement that leaves rows alone, beside one that does not: each template is a statement of its own.
    expect(
      change(
        text,
        text.replace("    ],", "      `CREATE INDEX IF NOT EXISTS photos_by_state ON channel_photos (state)`,\n    ],"),
      ),
    ).toMatchObject(pitr);
    // Nothing in the text says where a migration ends, so the file's other code counts too.
    expect(change(text, text.replace("asked_at < $1", "asked_at <= $1"))).toMatchObject(fork);
    expect(change(text, `${text}\nexport const PHOTO_LIMIT = 4;\n`)).toMatchObject(pitr);
    // The same change in a file that declares no migration and is not named for a schema.
    const plain = text.replace("migrationId", "id");
    expect(change(plain, plain.replace("asked_at < $1", "asked_at <= $1"))).toMatchObject(pitr);
  });

  it("needs no fork for statements that run only in an empty database", () => {
    const files = {
      "bounded-contexts/catalog/support/authoring-support/schema.ts": [
        '      emptyDatabaseStatements: ["DELETE FROM catalog_operator_session_grants"],',
      ],
      "infrastructure/bounded-context-runtime/native-schema-bootstrap/src/schema.rs": [
        '{ "id": "b", "description": "Data.", "statements": [], "whenEmpty": ["DELETE FROM cards"] },',
      ],
      "bounded-contexts/catalog/features/items/read-model/migrations.ts": [
        "      emptyDatabaseStatements: [",
        '        "DELETE FROM grants",',
        '        "TRUNCATE drafts",',
        "      ],",
      ],
    };
    expect(classify(files).record).toMatchObject(pitr);
    // Only the list itself is left out.
    expect(
      classify({ [schema]: ['{ statements: ["DROP TABLE grants"], emptyDatabaseStatements: ["DELETE FROM a"] },'] })
        .record,
    ).toMatchObject(fork);
    // A bracket inside the list ends it early, and what follows counts.
    expect(
      classify({
        [schema]: ["emptyDatabaseStatements: [", '  "UPDATE a SET b = ARRAY[1]",', '  "DROP TABLE grants",', "],"],
      }).record,
    ).toMatchObject(fork);
  });

  it("takes every mention of a data step but a call of a migration's own", () => {
    expect(
      classify({
        "contracts/bounded-context-module/index.ts": [
          "  await migration.dataStep(client);",
          "  await migration.dataStep?.(client);",
          "  await migration.dataStep ?. (client);",
        ],
      }).record,
    ).toMatchObject(pitr);
    for (const line of [
      "  dataStep: indexOrderSetsByDigest,",
      "    async dataStep(db) {",
      "  dataStep,",
      "  const { migrationId: id, dataStep } = migration;",
      // An assignment registers a step as a property does, and a read is not told from one.
      "  migration.dataStep = purge;",
      "  Object.assign(migration, { dataStep: purge });",
      "  return migration.dataStep === undefined;",
    ]) {
      expect(classify({ [schema]: ["  {", '    migrationId: "20270101_backfill",', line] }).record).toMatchObject(fork);
    }
  });

  it("relies on point-in-time recovery for code that reads or appends events, whatever its file is called", () => {
    expect(
      classify({
        [eventStore]: [
          "const position = rows[0].global_position;",
          "const sql = `SELECT stream_id FROM ${eventsTable} WHERE global_position > $1`;",
        ],
        "infrastructure/event-core-postgres/native-event-store/src/store.rs": [
          '"INSERT INTO event_store_events (stream_id, payload) VALUES ($1, $2)"',
        ],
        "infrastructure/event-core-postgres/native-event-store/src/pool.rs": ["let size = 4;"],
        [eventSchema]: ["CREATE INDEX IF NOT EXISTS events_by_type ON events (type);"],
        "bounded-contexts/ordering/domain/order-upcaster.ts": ["return { ...event, schemaVersion: 2 };"],
        // Moving a stream's head and appending are what ordinary code does to events.
        "bounded-contexts/ordering/features/orders/api/append.ts": [
          "UPDATE event_store_streams SET current_version = $2 WHERE stream_id = $1;",
          "INSERT INTO event_store_events (stream_id) VALUES ($1);",
          "DELETE FROM event_store_events_outbox WHERE id = $1;",
        ],
      }).record,
    ).toMatchObject(pitr);
  });

  it.each([
    ["a table it names through a variable", eventStore, "await db.query(`DELETE FROM ${eventsTable}`);"],
    ["a table it names through a variable", eventStore, "await db.query(`UPDATE ${streamsTable} SET version = 0`);"],
    [
      "a reservation",
      "infrastructure/event-core-postgres/owner-stream-reservation.ts",
      '"UPDATE event_owner_stream_reservations SET status = $2 WHERE reservation_id = $1"',
    ],
  ])("requires a fork when the code that stores events rewrites %s: %s adds %s", (_case, filePath, line) => {
    expect(classify({ [filePath]: [line] }).record).toMatchObject(fork);
  });

  it.each([
    [eventStore, "await db.query(`DELETE FROM event_store_events WHERE stream_id = $1`, [id]);"],
    [reset, "await db.query(", "  `DELETE FROM", "     event_store_events WHERE stream_id = $1`,", "  [id],", ");"],
    [reset, 'await db.query(`UPDATE "public"."event_store_events" SET payload = $2 WHERE event_id = $1`, row);'],
    [
      "infrastructure/event-core-postgres/native-event-store/src/store.rs",
      'const FIX: &str = "update only public.event_store_events set payload = $2";',
    ],
    [reset, 'await deleteRows(client, "DELETE FROM event_store_streams WHERE stream_id LIKE $1");'],
    [
      reset,
      "MERGE INTO event_store_events e USING fixes f ON e.event_id = f.event_id",
      "WHEN MATCHED THEN UPDATE SET payload = f.payload;",
    ],
    [
      reset,
      'MERGE INTO "public"."event_store_events" e USING gone g ON e.event_id = g.event_id WHEN MATCHED THEN DELETE;',
    ],
    [
      reset,
      "merge into only event_store_streams s using gone g on s.stream_id = g.stream_id when matched then delete;",
    ],
    [eventSchema, "ALTER TABLE event_store_events ALTER COLUMN payload TYPE jsonb;"],
  ])("requires a fork when %s deletes or rewrites events: %s", (filePath, ...lines) => {
    expect(classify({ [filePath]: lines }).record).toMatchObject(fork);
  });

  it("judges a row rewrite in the code that stores events by its whole statement", () => {
    const before = [
      "async function forget(db, streamId) {",
      "  await db.query(",
      "    `DELETE FROM ${eventsTable}",
      "      WHERE stream_id = $1`,",
      "    [streamId],",
      "  );",
      "}",
    ].join("\n");
    const change = (release) => classify({ [eventStore]: { base: before, release } }).record;

    expect(change(before.replace("\n      WHERE stream_id = $1", ""))).toMatchObject(fork);
    expect(change(`${before}\nexport const PAGE = 100;\n`)).toMatchObject(pitr);
    expect(change(null)).toMatchObject(pitr);

    // A template with a placeholder can hold another template, so it is not cut at its quotes.
    const nested = "await db.query(`DELETE FROM ${eventsTable} ${all ? `` : `WHERE stream_id = $1`}`, values);";
    expect(
      classify({ [eventStore]: { base: nested, release: nested.replace("stream_id = $1", "stream_id <> $1") } }).record,
    ).toMatchObject(fork);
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
