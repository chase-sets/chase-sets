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

// A fork saves time only when a release can damage, for every reader at once, rows that events cannot put back:
// schema work on a table that no projection refills from empty. Any other mistake, a wrong event included, is undone
// with point-in-time recovery, a revert or a correcting event, so code that reads or appends events needs no fork.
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
const DROPPED_OBJECT = /\bDROP\s+(?:SCHEMA|TYPE|SEQUENCE)\b/i;
const DROPPED_TABLES = /\bDROP\s+TABLE\b\s*(?:IF\s+EXISTS\s+)?(?<tables>.*)$/i;
const TRUNCATED_TABLES = /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(?<tables>[\w"$].*)$/i;
const ALTERED_TABLE_STATEMENTS = [
  /\bDROP\s+COLUMN\b/i,
  /\bALTER\s+TABLE\b.*\bDROP\s+(?!(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)[\w"$]/i,
  /\bALTER\s+COLUMN\b/i,
  /\bALTER\s+[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+(?:UN)?LOGGED\b/i,
  /\bRENAME\s+(?:TO|COLUMN|CONSTRAINT|[\w"]+\s+TO)\b/,
  /\balter\s+table\b.*\brename\b/i,
];
const ALTERED_TABLE = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?<table>[^\s;]+)/i;
// The hook with which a registered migration rewrites rows, where a migration defines it. Its statements may stand in
// any file and name no table here.
const MIGRATION_DATA_STEP = /(?<![.\w])dataStep\s*(?::|\(|=(?!=))/;
// These statements run only in a database that holds no event and no applied migration, so never on stored rows. The
// schema that an image exports calls the list `whenEmpty`.
const EMPTY_DATABASE_STATEMENTS = /(?:\bemptyDatabaseStatements|"whenEmpty")\s*:\s*\[[^\]]*\]/g;
// Ordinary code updates and deletes rows all the time. Schema work does it once, to rows already stored. A whole file
// is schema work by its name. In any other file, the braces around a `migrationId` are.
const SCHEMA_FILE = /(?:schema|migrations?)[^/]*\.[a-z]+$|\/migrations?\//i;
const MIGRATION = /\bmigrationId\b/g;
const ROW_REWRITES = [
  /\bDELETE\s+FROM\b(?:\s+(?:ONLY\s+)?(?<table>[^\s;]+))?/i,
  /\bUPDATE\s+(?:ONLY\s+)?(?!(?:SET|ON|OF|OR|SKIP|NOWAIT)\b)(?<table>[\w."$][^\s;]*)/,
  /\bupdate\s+(?:only\s+)?(?<table>[\w."$]+)\s+set\b/i,
];
// Events are what everything else is rebuilt from, and ordinary code only appends them. Deleting or rewriting them,
// or deleting a stream's head, counts in any file.
const EVENT_ROW_REWRITE =
  /\b(?:DELETE\s+FROM|UPDATE)\s+(?:ONLY\s+)?(?:public\.)?"?(?<events>event_store_events)\b|\bDELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?"?(?<streams>event_store_streams)\b/i;
const DEPLOYED_ROOTS = ["bounded-contexts", "contracts", "deployables", "infrastructure"];
const STATEMENT_FILES = DEPLOYED_ROOTS.flatMap((root) =>
  ["js", "mjs", "rs", "sql", "ts"].map((extension) => `:(glob)${root}/**/*.${extension}`),
);
// A helper that tests keep beside the code they test. It runs in production only if deployed code names it.
const TEST_SUPPORT_FILE = /[.-]test-support\.[cm]?[jt]sx?$/;
const TABLE_NAME = /^(?:public\.)?(?<name>[a-z_][a-z0-9_]*)$/i;
const CONTEXT_OF_FILE = /^bounded-contexts\/(?<context>[^/]+)\//;
const PROJECTION_MANIFEST = /^bounded-contexts\/[^/]+\/(?:context\.json|.+\/metadata\.json)$/;
// How far back the table of a statement is looked for when its line does not name one.
const STATEMENT_LOOK_BACK_LINES = 40;

// The tables one statement can change: names, or null when the statement does not say. No entry: it changes no rows.
function changedTables(statement, { schemaWork, alteredTableBefore }) {
  const tables = [];
  let unknown = DROPPED_OBJECT.test(statement) || MIGRATION_DATA_STEP.test(statement);
  let found = unknown;
  for (const list of [DROPPED_TABLES, TRUNCATED_TABLES]) {
    const listed = list.exec(statement)?.groups.tables;
    if (listed === undefined) continue;
    found = true;
    // CASCADE reaches tables that the statement does not name.
    if (/\bCASCADE\b/i.test(listed)) unknown = true;
    const names = listed
      .replace(/\s+(?:(?:RESTART|CONTINUE)\s+IDENTITY|RESTRICT)\b/gi, "")
      .replace(/["'`)\]},\s]+$/, "");
    tables.push(...names.split(",").map(tableName));
  }
  if (ALTERED_TABLE_STATEMENTS.some((pattern) => pattern.test(statement))) {
    found = true;
    const altered = ALTERED_TABLE.exec(statement)?.groups.table;
    tables.push(altered === undefined ? alteredTableBefore() : tableName(altered));
  }
  const events = EVENT_ROW_REWRITE.exec(statement)?.groups;
  if (events) {
    found = true;
    tables.push((events.events ?? events.streams).toLowerCase());
  }
  if (schemaWork) {
    for (const rewrite of ROW_REWRITES) {
      const rewritten = rewrite.exec(statement);
      if (!rewritten) continue;
      found = true;
      tables.push(tableName(rewritten.groups.table));
    }
  }
  if (!found) return undefined;
  return unknown || tables.includes(null) ? null : [...new Set(tables)];
}

function tableName(text) {
  const bare = String(text ?? "")
    .trim()
    .replace(/^["'`(]+|["'`)\],]+$/g, "");
  return TABLE_NAME.exec(bare)?.groups.name.toLowerCase() ?? null;
}

// The table of the ALTER TABLE that a later line of the same statement belongs to. A statement or a string that ends
// in between makes the table unknown.
function alteredTableBefore(lines, lineNumber) {
  if (!lines || !Number.isInteger(lineNumber)) return null;
  for (let index = lineNumber - 2; index >= 0 && index >= lineNumber - 2 - STATEMENT_LOOK_BACK_LINES; index -= 1) {
    const altered = [...lines[index].matchAll(new RegExp(ALTERED_TABLE.source, "gi"))].at(-1);
    const rest = altered ? lines[index].slice(altered.index + altered[0].length) : lines[index];
    if (/[;`"]/.test(rest)) return null;
    if (altered) return tableName(altered.groups.table);
  }
  return null;
}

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

// The tables of a context that a projection empties and refills from events whenever it is rebuilt. A table that any
// group keeps across a rebuild, or that no group owns, is not among them.
export function readRebuildableTables(commit, context, { listFiles, readFile }) {
  const owned = new Map();
  for (const filePath of listFiles(commit, `bounded-contexts/${context}`)) {
    if (!PROJECTION_MANIFEST.test(filePath)) continue;
    const groups = JSON.parse(readFile(commit, filePath)).projectionGroups ?? [];
    if (!Array.isArray(groups)) throw new Error(`${filePath} has no list of projection groups`);
    for (const group of groups) {
      if (!Array.isArray(group?.ownedTables)) throw new Error(`${filePath} has a projection group without tables`);
      for (const table of group.ownedTables) {
        const name = String(table).toLowerCase();
        owned.set(name, (owned.get(name) ?? true) && group.resetStrategy === "truncate-owned-tables");
      }
    }
  }
  return new Set([...owned].filter(([, rebuilt]) => rebuilt).map(([name]) => name));
}

// The statements a release added that can change rows events cannot rebuild, one per file. A table counts as rebuilt
// only when both the release and the commit production runs say so; a statement that names none counts as not.
export function storedDataMatches(addedLines, source = {}) {
  const rebuildable = new Map();
  const isRebuildable = (filePath, table) => {
    const context = CONTEXT_OF_FILE.exec(filePath)?.groups.context;
    if (!context || !source.readFile || !source.listFiles) return false;
    try {
      return [source.baseCommit, source.releaseCommit].every((commit) => {
        const key = `${commit}/${context}`;
        if (!rebuildable.has(key)) rebuildable.set(key, readRebuildableTables(commit, context, source));
        return rebuildable.get(key).has(table);
      });
    } catch {
      // Projection manifests that cannot be read prove nothing about the table.
      return false;
    }
  };
  const releaseText = new Map();
  const readReleaseText = (filePath) => {
    if (!releaseText.has(filePath)) {
      let text = null;
      try {
        text = source.readFile ? source.readFile(source.releaseCommit, filePath) : null;
      } catch {
        // A file that cannot be read is judged by its lines alone.
      }
      releaseText.set(filePath, text);
    }
    return releaseText.get(filePath);
  };
  const migrations = new Map();
  const isSchemaWork = (filePath, lineNumber) => {
    if (SCHEMA_FILE.test(filePath)) return true;
    const text = readReleaseText(filePath);
    // A file that cannot be read, or a line whose place in it is unknown, may be a migration.
    if (text === null) return true;
    if (!migrations.has(filePath)) migrations.set(filePath, migrationLines(text));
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
  const spared = new Map();
  const testSupport = new Set();
  for (const { filePath, line, lineNumber } of addedLines) {
    if (matches.has(filePath) || testSupport.has(filePath) || isTestOnlyOrDocumentationFile(filePath)) continue;
    const rewritesRows = ROW_REWRITES.some((rewrite) => rewrite.test(line));
    const schemaWork = rewritesRows && isSchemaWork(filePath, lineNumber);
    // A string can hold a whole script with its line ends written out.
    const text = line.replace(EMPTY_DATABASE_STATEMENTS, "").replace(/\\[nrt]/g, " ");
    const changed = text
      .split(";")
      .map((statement, index) =>
        changedTables(statement, {
          schemaWork,
          // Only the first statement of a line can continue one from the lines before it.
          alteredTableBefore: () =>
            index === 0 ? alteredTableBefore(readReleaseText(filePath)?.split("\n"), lineNumber) : null,
        }),
      )
      .filter((tables) => tables !== undefined);
    // A statement that the split tore apart still counts, with no table.
    if (changed.length === 0 && changedTables(text, { schemaWork, alteredTableBefore: () => null }) !== undefined)
      changed.push(null);
    for (const tables of changed) {
      const kept = tables?.filter((table) => !isRebuildable(filePath, table));
      if (tables !== null && kept.length === 0) {
        spared.set(filePath, [...new Set([...(spared.get(filePath) ?? []), ...tables])]);
        continue;
      }
      if (isTestSupport(filePath)) {
        testSupport.add(filePath);
        break;
      }
      matches.set(filePath, {
        filePath,
        ruleId: "stored-data-statement",
        reason: kept
          ? `Schema work can change stored rows of ${kept.join(", ")}, which events cannot rebuild.`
          : "A statement that drops, rewrites or renames stored data names no table that events can rebuild.",
        tables: kept ?? null,
      });
      break;
    }
  }
  return {
    matches: [...matches.values()],
    // Statements that touch only tables a projection refills from events. They are recorded, not acted on.
    rebuildableTables: [...spared].map(([filePath, tables]) => ({ filePath, tables })),
    // Test helpers with such statements that no deployed file names.
    testSupportFiles: [...testSupport],
  };
}

function git(args, { exec = execFileSync, cwd } = {}) {
  return exec("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8", maxBuffer: 1024 ** 3 });
}

export function listCommitFiles(commit, directory, options) {
  return git(["ls-tree", "-r", "--name-only", "-z", commit, "--", directory], options).split("\0").filter(Boolean);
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
  let storedData = { rebuildableTables: [], testSupportFiles: [] };
  if (runtimeFiles.length > 0 || changedFiles.length === 0) {
    storedData = releaseStoredDataMatches(options, dependencies);
    matches.push(...storedData.matches);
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
    rebuildableTables: storedData.rebuildableTables,
    testSupportFiles: storedData.testSupportFiles,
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
    baseCommit,
    releaseCommit,
    listFiles: dependencies.listFiles ?? listCommitFiles,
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
      rebuildableTables: [],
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
