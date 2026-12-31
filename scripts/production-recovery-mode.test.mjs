import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PRODUCTION_RECOVERY_MODE_VERSION,
  classifyProductionRecoveryMode,
  parseProductionRecoveryModeArgs,
  readAddedLines,
} from "./production-recovery-mode.mjs";

const RELEASE_COMMIT = "a".repeat(40);
const BASE_COMMIT = "b".repeat(40);

// Classifies a release that changed these files by adding these lines to them.
function classify(added, options = {}) {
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
        Object.entries(added).flatMap(([filePath, lines]) => lines.map((line) => ({ filePath, line }))),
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
    ["infrastructure/event-core-postgres/event-store.ts", "event-store-contract"],
    ["infrastructure/event-core-postgres/schema.sql", "event-store-contract"],
    ["infrastructure/event-core-postgres/owner-stream-reservation.ts", "event-store-contract"],
    ["infrastructure/event-core-postgres/native-event-store/src/store.rs", "event-store-contract"],
    ["infrastructure/event-core-postgres/native-owner-writes/src/journal.rs", "event-store-contract"],
    ["bounded-contexts/ordering/domain/order-upcaster.ts", "event-store-contract"],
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
      { filePath: "bounded-contexts/a/schema.ts", line: "DROP TABLE after;" },
      { filePath: "infrastructure/kärt/new.sql", line: "TRUNCATE jobs;" },
      { filePath: "infrastructure/kärt/new.sql", line: "++ b/other.ts" },
      { filePath: "infrastructure/raw.ts", line: "a\0b" },
      { filePath: "infrastructure/raw.ts", line: "DROP TABLE raw;" },
    ]);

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
    changedFiles.push("infrastructure/event-core-postgres/event-store.ts");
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
    expect(result.record.matchedRules[0]).toMatchObject({ ruleId: "event-store-contract" });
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
