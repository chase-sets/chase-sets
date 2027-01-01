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
// Each is judged whole, from one semicolon to the next, so that a table named on the next line and a condition or
// guard that was taken away are both seen.
const DESTRUCTIVE_STATEMENTS = [
  /\bDROP\s+(?:TABLE|COLUMN|SCHEMA|TYPE|SEQUENCE)\b/i,
  /\bTRUNCATE\s+[\w"$]/i,
  /\bALTER\s+COLUMN\b/i,
  /\bALTER\s+[\w"]+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+(?:UN)?LOGGED\b/i,
  /\bRENAME\s+(?:TO|COLUMN|CONSTRAINT|[\w"]+\s+TO)\b/,
  // A column dropped or renamed without the word COLUMN, on a later line of its ALTER TABLE. A quote in between may
  // end the string that holds the ALTER TABLE, so such a statement is left to the lines below.
  /\bALTER\s+TABLE\b[^'"`]*\bDROP\s+(?!(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)[\w"$]/i,
  /\balter\s+table\b[^'"`]*\brename\b/i,
  // Events are what everything else is rebuilt from, and ordinary code only appends them.
  /\b(?:DELETE\s+FROM|UPDATE)\s+(?:ONLY\s+)?[\w."]*\bevent_store_events\b/i,
  /\bDELETE\s+FROM\s+(?:ONLY\s+)?[\w."]*\bevent_store_streams\b/i,
  /\bMERGE\s+INTO\s+(?:ONLY\s+)?[\w."]*\bevent_store_events\b[\s\S]*\bTHEN\s+(?:UPDATE|DELETE)\b/i,
  /\bMERGE\s+INTO\s+(?:ONLY\s+)?[\w."]*\bevent_store_streams\b[\s\S]*\bTHEN\s+DELETE\b/i,
];
// These say what they do in two places, and between two semicolons of a program the second place can belong to
// another statement. They are judged on each line a release adds.
const DESTRUCTIVE_LINES = [
  /\bALTER\s+TABLE\b.*\bDROP\s+(?!(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)[\w"$]/i,
  /\balter\s+table\b.*\brename\b/i,
  // The hook with which a registered migration rewrites rows: a property, a shorthand, a method or an assignment to
  // one. Only a call of a migration's own step is no change.
  /(?<!\.)\bdataStep\b|\bdataStep\b(?!\s*(?:\?\.\s*)?\()/,
];
// These statements run only in a database that holds no event and no applied migration, so never on stored rows. The
// schema that an image exports calls the list `whenEmpty`. A `]` inside the list ends it early, and the rest counts.
const EMPTY_DATABASE_STATEMENTS = /(?:\bemptyDatabaseStatements|"whenEmpty")\s*:\s*\[[^\]]*\],?/g;
// Ordinary code updates and deletes rows all the time. Schema work does it once, to rows already stored: a file
// named for a schema or migration, and any file that declares a migration. The code that stores events names their
// tables through variables, so every row rewrite there counts too.
const SCHEMA_FILE = /(?:schema|migrations?)[^/]*\.[a-z]+$|\/migrations?\//i;
const MIGRATION = /\bmigrationId\b/;
const EVENT_STORE_FILE =
  /(?:event-store|eventstore|upcaster|event-upcaster|stored-events?)|^infrastructure\/event-core-postgres\/(?:schema\.|owner-stream-reservation\.|native-owner-writes\/src\/)/i;
const ROW_REWRITES = [
  /\bDELETE\s+FROM\b/i,
  /\bUPDATE\s+(?:ONLY\s+)?(?!(?:SET|ON|OF|OR|SKIP|NOWAIT)\b)[\w."$]/,
  /\bupdate\s+(?:only\s+)?[\w."$]+\s+set\b/i,
  /\bMERGE\s+INTO\b[\s\S]*\bTHEN\s+(?:UPDATE|DELETE)\b/i,
];
const STORED_DATA_REASON = "A statement that drops, rewrites or renames stored data was added or changed.";
const DEPLOYED_ROOTS = ["bounded-contexts", "contracts", "deployables", "infrastructure"];
const STATEMENT_FILES = DEPLOYED_ROOTS.flatMap((root) =>
  ["js", "mjs", "rs", "sql", "ts"].map((extension) => `:(glob)${root}/**/*.${extension}`),
);
// A helper that tests keep beside the code they test. It runs in production only if deployed code names it.
const TEST_SUPPORT_FILE = /[.-]test-support\.[cm]?[jt]sx?$/;

// The lines and the statements of a file as they are written, without the statements that run only in an empty
// database. Only the two ways to end a line are made one. Nothing else is changed before two texts are compared: a
// space, a line end or a backslash can change what SQL means, after a `--` or inside a quoted value, and what a
// backslash stands for depends on the kind of string around it.
function piecesOf(filePath, text) {
  const read = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(EMPTY_DATABASE_STATEMENTS, "");
  // A template without a placeholder cannot hold another template, so it ends at its own quote.
  const endsAtQuote = (statement) => /\.[cm]?[jt]s$/.test(filePath) && !statement.includes("${");
  return {
    // A line that ends in a backslash can carry on in the next one.
    lines: read.split(/(?<!\\)\n/),
    statements: read
      .split(";")
      .flatMap((statement) => (endsAtQuote(statement) ? statement.split(/(?<!\\)`/) : [statement])),
  };
}

// Whether a piece holds what a pattern looks for, as it is written or as a string would hold it when the program
// runs: with its line ends and tabs written out, and carried on over a line end that a backslash hides.
function holds(patterns, piece) {
  const cooked = piece
    .replace(/\\\n/g, "")
    .replace(/\\r\\n|\\[nr]/g, "\n")
    .replace(/\\t/g, "\t");
  return [piece, cooked].some((view) => patterns.some((pattern) => pattern.test(view)));
}

// The pieces that a text holds more often than the text before it did.
function added(before, after) {
  const had = new Map();
  for (const piece of before) had.set(piece, (had.get(piece) ?? 0) + 1);
  return after.filter((piece) => {
    const left = had.get(piece) ?? 0;
    had.set(piece, left - 1);
    return left < 1;
  });
}

// The files in which a release added or changed a statement that can change rows already stored, whatever table it
// names, and the test helpers among them that no deployed file names. Each file comes with its text at the merge base
// of the release and the commit production runs, and in the release; `null` stands for a file a commit does not have.
export function storedDataMatches(changedFiles, source = {}) {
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

  const matches = [];
  const testSupportFiles = [];
  for (const { filePath, baseText, releaseText } of changedFiles) {
    if (releaseText === null || isTestOnlyOrDocumentationFile(filePath)) continue;
    const rewritesCount = MIGRATION.test(releaseText) || SCHEMA_FILE.test(filePath) || EVENT_STORE_FILE.test(filePath);
    const before = piecesOf(filePath, baseText);
    const after = piecesOf(filePath, releaseText);
    const statement =
      added(before.statements, after.statements).find(
        (text) => holds(DESTRUCTIVE_STATEMENTS, text) || (rewritesCount && holds(ROW_REWRITES, text)),
      ) ?? added(before.lines, after.lines).find((line) => holds(DESTRUCTIVE_LINES, line));
    if (statement === undefined) continue;
    if (isTestSupport(filePath)) testSupportFiles.push(filePath);
    else
      matches.push({
        filePath,
        ruleId: "stored-data-statement",
        reason: STORED_DATA_REASON,
        statement: statement.replace(/\s+/g, " ").trim().slice(0, 200),
      });
  }
  return { matches, testSupportFiles };
}

function git(args, { exec = execFileSync, cwd, ...options } = {}) {
  return exec("git", ["-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1024 ** 3,
    ...options,
  });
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

// The files a release changed since it left the base, each with its whole text before and after.
export function readChangedFiles(baseCommit, releaseCommit, options) {
  const from = git(["merge-base", baseCommit, releaseCommit], options).trim();
  const names = git(
    ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, releaseCommit, "--", ...STATEMENT_FILES],
    options,
  )
    .split("\0")
    .filter(Boolean);
  if (names.length === 0) return [];
  // One name per line is how the texts are asked for, so a name that holds a line end cannot be asked for.
  if (names.some((name) => name.includes("\n"))) throw new Error("a changed file has a line end in its name");
  const asked = names.flatMap((name) => [`${from}:${name}`, `${releaseCommit}:${name}`]);
  const answer = git(["cat-file", "--batch"], {
    ...options,
    encoding: "buffer",
    input: Buffer.from(`${asked.join("\n")}\n`),
  });
  let offset = 0;
  const texts = asked.map((object) => {
    const end = answer.indexOf("\n", offset);
    const header = end < 0 ? "" : answer.toString("utf8", offset, end);
    offset = end + 1;
    if (header === `${object} missing`) return null;
    const size = Number(/^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1]);
    offset += size + 1;
    if (!Number.isInteger(size) || offset > answer.length) throw new Error(`git did not return ${object}`);
    return answer.toString("utf8", offset - size - 1, offset - 1);
  });
  if (offset !== answer.length) throw new Error("git did not return only the texts it was asked for");
  return names.map((filePath, index) => ({
    filePath,
    baseText: texts[2 * index],
    releaseText: texts[2 * index + 1],
  }));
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
  const read = dependencies.readChangedFiles ?? readChangedFiles;
  const source = {
    releaseCommit,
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
