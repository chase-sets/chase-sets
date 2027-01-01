#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isTestOnlyOrDocumentationFile } from "./change-scope.mjs";
import { isCommitSha, readEnv, readOption } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";

export const PRODUCTION_RECOVERY_MODE_VERSION = "production-recovery-mode/v1";

// A fork saves time only when a release can damage stored data for every reader at once: schema work, or code that
// deletes or rewrites events. Any other mistake, a wrong event included, is undone with point-in-time recovery, a
// revert or a correcting event, so code that reads or appends events needs no fork.
const PRECREATED_FORK_RULES = [
  {
    id: "production-database-topology",
    pattern: /^infrastructure\/digitalocean\/platform\/.*(?:database|postgres|pool|grant|schema)/i,
    reason: "Production database topology or access control infrastructure changed.",
  },
  {
    id: "restore-point-helper",
    pattern: /^scripts\/production-db-restore-point\.mjs$/,
    reason: "Restore-point creation helper changed.",
  },
];

// Adding a table, column or index leaves stored rows as they are. These statements do not. They count in any file.
const DESTRUCTIVE_STATEMENTS = [
  /\bDROP\s+(?:TABLE|COLUMN|SCHEMA|TYPE|SEQUENCE)\b/i,
  /\bALTER\s+TABLE\b.*\bDROP\s+(?!(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)[\w"$]/i,
  /\bTRUNCATE\s+[\w"$]/i,
  /\bALTER\s+COLUMN\b/i,
  /\bALTER\s+[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+(?:UN)?LOGGED\b/i,
  /\bRENAME\s+(?:TO|COLUMN|CONSTRAINT|[\w"]+\s+TO)\b/,
  /\balter\s+table\b.*\brename\b/i,
  // The hook with which a registered migration rewrites rows, where a migration defines it, not where code mentions it.
  /(?<![.\w])dataStep\s*(?::|\(|=(?!=))/,
  // Events are what everything else is rebuilt from, and ordinary code only appends them.
  /\b(?:DELETE\s+FROM|UPDATE)\s+(?:ONLY\s+)?(?:public\.)?"?event_store_events\b/i,
  /\bDELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?"?event_store_streams\b/i,
];
// These statements run only in a database that holds no event and no applied migration, so never on stored rows. The
// schema that an image exports calls the list `whenEmpty`.
const EMPTY_DATABASE_STATEMENTS = /(?:\bemptyDatabaseStatements|"whenEmpty")\s*:\s*\[[^\]]*\]/g;
// Ordinary code updates and deletes rows all the time. Schema work does it once, to rows already stored. A whole file
// is schema work by its name. In any other file, the braces around a `migrationId` are.
const SCHEMA_FILE = /(?:schema|migrations?)[^/]*\.[a-z]+$|\/migrations?\//i;
const MIGRATION = /\bmigrationId\b/g;
const ROW_REWRITES = [
  /\bDELETE\s+FROM\b/i,
  /\bUPDATE\s+(?:ONLY\s+)?(?!(?:SET|ON|OF|OR|SKIP|NOWAIT)\b)[\w."$]/,
  /\bupdate\s+(?:only\s+)?[\w."$]+\s+set\b/i,
];
const STORED_DATA_REASON = "A statement that drops, rewrites or renames stored data was added.";
const DEPLOYED_ROOTS = ["bounded-contexts", "contracts", "deployables", "infrastructure"];
const STATEMENT_FILES = DEPLOYED_ROOTS.flatMap((root) =>
  ["js", "mjs", "rs", "sql", "ts"].map((extension) => `:(glob)${root}/**/*.${extension}`),
);
// A helper that tests keep beside the code they test. It runs in production only if deployed code names it.
const TEST_SUPPORT_FILE = /[.-]test-support\.[cm]?[jt]sx?$/;

// The first and last line of each migration a file declares, or null when its braces do not say where one ends.
function migrationLines(text) {
  const lineOf = (index) => text.slice(0, index).split("\n").length;
  const ranges = [];
  for (const { index } of text.matchAll(MIGRATION)) {
    let start = index;
    let depth = 0;
    while (start > 0 && depth >= 0) {
      start -= 1;
      if (text[start] === "}") depth += 1;
      else if (text[start] === "{") depth -= 1;
    }
    if (depth >= 0) return null;
    let end = start;
    depth = 0;
    do {
      if (text[end] === "{") depth += 1;
      else if (text[end] === "}") depth -= 1;
      end += 1;
    } while (depth > 0 && end < text.length);
    if (depth > 0) return null;
    ranges.push([lineOf(start), lineOf(end - 1)]);
  }
  return ranges;
}

// The files in which a release added a statement that can change rows already stored, whatever table it names, and
// the test helpers among them that no deployed file names.
export function storedDataMatches(addedLines, source = {}) {
  const migrations = new Map();
  // A file that cannot be read, braces that do not close, and a line whose place in a file with a migration is
  // unknown all count as inside a migration.
  const isInMigration = (filePath, lineNumber) => {
    if (!migrations.has(filePath)) {
      let ranges = null;
      try {
        if (source.readFile) ranges = migrationLines(source.readFile(source.releaseCommit, filePath));
      } catch {
        // Where its migrations are stays unknown.
      }
      migrations.set(filePath, ranges);
    }
    const ranges = migrations.get(filePath);
    if (ranges === null || (ranges.length > 0 && !Number.isInteger(lineNumber))) return true;
    return ranges.some(([first, last]) => lineNumber >= first && lineNumber <= last);
  };

  // True when nothing but tests, documents and other such helpers name the file anywhere in the deployed code.
  const runsOnlyInTests = (filePath, seen = new Set()) => {
    if (isTestOnlyOrDocumentationFile(filePath) || seen.has(filePath)) return true;
    if (!TEST_SUPPORT_FILE.test(filePath) || !source.findFilesNaming) return false;
    seen.add(filePath);
    const name = filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.[cm]?[jt]sx?$/, "");
    return source.findFilesNaming(source.releaseCommit, name).every((other) => runsOnlyInTests(other, seen));
  };
  const isTestSupport = (filePath) => {
    try {
      return TEST_SUPPORT_FILE.test(filePath) && runsOnlyInTests(filePath);
    } catch {
      // A search that fails proves nothing about who names the file.
      return false;
    }
  };

  const matches = new Map();
  const testSupport = new Set();
  for (const { filePath, line, lineNumber } of addedLines) {
    if (matches.has(filePath) || testSupport.has(filePath) || isTestOnlyOrDocumentationFile(filePath)) continue;
    // A string can hold a whole script with its line ends written out.
    const text = line.replace(EMPTY_DATABASE_STATEMENTS, "").replace(/\\[nrt]/g, " ");
    const changesStoredRows =
      DESTRUCTIVE_STATEMENTS.some((statement) => statement.test(text)) ||
      (ROW_REWRITES.some((statement) => statement.test(text)) &&
        (SCHEMA_FILE.test(filePath) || isInMigration(filePath, lineNumber)));
    if (!changesStoredRows) continue;
    if (isTestSupport(filePath)) testSupport.add(filePath);
    else matches.set(filePath, { filePath, ruleId: "stored-data-statement", reason: STORED_DATA_REASON });
  }
  return { matches: [...matches.values()], testSupportFiles: [...testSupport] };
}

function git(args, { exec = execFileSync, cwd } = {}) {
  return exec("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8", maxBuffer: 1024 ** 3 });
}

export function readCommitFile(commit, filePath, options) {
  return git(["show", `${commit}:${filePath}`], options);
}

// The deployed files of a commit whose text holds these words.
export function findCommitFilesNaming(commit, words, options) {
  try {
    return git(["grep", "-l", "-z", "--text", "-F", "-e", words, commit, "--", ...DEPLOYED_ROOTS], options)
      .split("\0")
      .filter(Boolean)
      .map((name) => name.slice(commit.length + 1));
  } catch (error) {
    // git grep exits with 1 and no output when no file holds the words.
    if (error?.status === 1 && !String(error.stdout ?? "")) return [];
    throw error;
  }
}

export function readAddedLines(baseCommit, releaseCommit, options) {
  const diff = git(
    ["diff", "--no-ext-diff", "--no-color", "--no-renames", "--text", "--unified=0"].concat(
      ["--src-prefix=a/", "--dst-prefix=b/", `${baseCommit}...${releaseCommit}`, "--"],
      STATEMENT_FILES,
    ),
    options,
  );
  const lines = [];
  let filePath = "";
  let inHeader = false;
  let lineNumber = 0;
  for (const text of diff.split("\n")) {
    // A file header can only follow the "---" header, so an added line that looks like one stays an added line.
    if (inHeader && text.startsWith("+++ ")) {
      inHeader = false;
      if (text !== "+++ /dev/null" && !text.startsWith("+++ b/")) throw new Error("a changed file has a quoted name");
      filePath = text.slice("+++ b/".length);
    } else if (text.startsWith("diff --git ")) inHeader = true;
    else if (!inHeader && text.startsWith("@@ ")) lineNumber = Number(/^@@ -\S+ \+(\d+)/.exec(text)?.[1]);
    else if (!inHeader && text.startsWith("+")) lines.push({ filePath, line: text.slice(1), lineNumber: lineNumber++ });
  }
  return lines;
}
export function parseProductionRecoveryModeArgs(argv, env = process.env) {
  return {
    outPath: readOption(argv, "--out") ?? readEnv("PRODUCTION_RECOVERY_MODE_OUT", env),
    githubOutputPath: readOption(argv, "--github-output") ?? readEnv("GITHUB_OUTPUT", env),
    releaseCommit: readOption(argv, "--release-commit") ?? readEnv("RELEASE_COMMIT", env),
    baseCommit: readOption(argv, "--base-commit") ?? readEnv("RELEASE_BASE_COMMIT", env),
    changedFilesJson: resolveChangedFilesJson(argv, env),
    forceRestorePoint: parseBoolean(
      readOption(argv, "--force-restore-point") ?? readEnv("FORCE_RESTORE_POINT", env) ?? "false",
      "FORCE_RESTORE_POINT",
    ),
    recoveryReason: readOption(argv, "--recovery-reason") ?? readEnv("RECOVERY_REASON", env) ?? "",
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
  };
}

// The release diff can list thousands of files (for example a cold-start
// production deploy whose base is a stale production branch). Passing that JSON
// inline as a single CLI argument exceeds the operating-system per-argument
// length limit, so the workflow hands it over through a file. An explicit
// --changed-files-json still wins for direct callers and tests.
function resolveChangedFilesJson(argv, env) {
  const inline = readOption(argv, "--changed-files-json");
  if (inline !== null) {
    return inline;
  }
  const filePath = readOption(argv, "--changed-files-file") ?? readEnv("CHANGED_FILES_FILE", env);
  if (filePath) {
    return readChangedFilesFile(filePath);
  }
  return readEnv("CHANGED_FILES_JSON", env) ?? "[]";
}

function readChangedFilesFile(filePath) {
  try {
    return readFileSync(filePath, "utf8").trim() || "[]";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read --changed-files-file "${filePath}": ${detail}`);
  }
}

export async function runProductionRecoveryMode(options) {
  const result = classifyProductionRecoveryMode(options);
  if (options.outPath) {
    await writeJsonRecord(options.outPath, result.record);
  }
  if (options.githubOutputPath) {
    await appendGitHubOutputs(options.githubOutputPath, githubOutputsForRecord(result.record));
  }
  return result;
}

export function classifyProductionRecoveryMode(options, dependencies = {}) {
  const errors = validateOptions(options);
  const changedFiles = errors.length === 0 ? parseChangedFiles(options.changedFilesJson) : [];
  // Tests and documents never run in production, so they cannot change its data. The record still lists them.
  const runtimeFiles = changedFiles.filter((filePath) => !isTestOnlyOrDocumentationFile(filePath));
  const matches = runtimeFiles.flatMap((filePath) =>
    PRECREATED_FORK_RULES.filter((rule) => rule.pattern.test(filePath)).map((rule) => ({
      filePath,
      ruleId: rule.id,
      reason: rule.reason,
    })),
  );

  // Only a list of nothing but tests and documents needs no look. An empty one proves nothing by itself.
  let testSupportFiles = [];
  if (runtimeFiles.length > 0 || changedFiles.length === 0) {
    const storedData = releaseStoredDataMatches(options, dependencies);
    matches.push(...storedData.matches);
    ({ testSupportFiles } = storedData);
  }

  let mode = "pitr";
  let reason =
    "Routine deploy can rely on DigitalOcean managed Postgres PITR/backups plus event-sourced projection replay.";
  if (matches.length > 0) {
    mode = "precreated-fork";
    reason = matches[0].reason;
  }
  if (options.forceRestorePoint) {
    mode = "manual-hold";
    reason = options.recoveryReason.trim() || "Operator requested a precreated production restore-point fork.";
  }

  const record = {
    schemaVersion: PRODUCTION_RECOVERY_MODE_VERSION,
    checkedAt: options.checkedAt,
    releaseCommit: options.releaseCommit ?? "",
    mode,
    reason,
    changedFiles,
    matchedRules: matches,
    testSupportFiles,
    restorePointRequired: mode === "precreated-fork" || mode === "manual-hold",
    fallbackRestoreProcedure:
      mode === "pitr"
        ? "Use DigitalOcean managed Postgres PITR/backups to create a new cluster, then replay projections from the event store."
        : "Use the precreated restore-point fork recorded in release health during the rollback/fix-forward window.",
    result: errors.length > 0 ? "failure" : "success",
    errors,
  };

  return { record, passesRecoveryModeGate: errors.length === 0 };
}

// Without the release's own text there is no proof that it leaves stored data alone, so it gets a fork.
function releaseStoredDataMatches({ baseCommit, releaseCommit }, dependencies) {
  const read = dependencies.readAddedLines ?? readAddedLines;
  const source = {
    releaseCommit,
    readFile: dependencies.readFile ?? readCommitFile,
    findFilesNaming: dependencies.findFilesNaming ?? findCommitFilesNaming,
  };
  try {
    if (!isCommitSha(baseCommit)) throw new Error("no base commit");
    return storedDataMatches(read(baseCommit, releaseCommit), source);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return {
      matches: [
        { filePath: "", ruleId: "release-diff-unread", reason: `The release's changes could not be read: ${detail}.` },
      ],
      testSupportFiles: [],
    };
  }
}

function validateOptions(options) {
  const errors = [];
  if (!isCommitSha(options.releaseCommit)) {
    errors.push("RELEASE_COMMIT must be a 40-character Git commit SHA.");
  }
  try {
    parseChangedFiles(options.changedFilesJson);
  } catch {
    errors.push("CHANGED_FILES_JSON must be a JSON array of file paths.");
  }
  if (options.forceRestorePoint && !options.recoveryReason.trim()) {
    errors.push("RECOVERY_REASON is required when FORCE_RESTORE_POINT is true.");
  }
  if (!Number.isFinite(Date.parse(options.checkedAt))) {
    errors.push("--checked-at must be an ISO-8601 timestamp.");
  }
  return errors;
}

function parseChangedFiles(value) {
  const parsed = JSON.parse(value || "[]");
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error("changed files must be strings");
  }
  return parsed.map((entry) => entry.trim()).filter(Boolean);
}

function githubOutputsForRecord(record) {
  return {
    production_recovery_mode: record.mode,
    production_recovery_reason: record.reason,
    production_restore_point_required: String(record.restorePointRequired),
    production_recovery_record_result: record.result,
  };
}

async function appendGitHubOutputs(path, values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value ?? "")}`);
  await appendFile(path, `${lines.join("\n")}\n`);
}

function parseBoolean(value, name) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false.`);
}

async function main(argv, env = process.env) {
  try {
    const result = await runProductionRecoveryMode(parseProductionRecoveryModeArgs(argv, env));
    console.log(JSON.stringify(result.record, null, 2));
    return result.passesRecoveryModeGate ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
