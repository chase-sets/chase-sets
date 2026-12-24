// The Platform PR jobs whose failures the weekly digest reads, with the step that runs Vitest. Jobs with
// `workspaces` run through scripts/run-workspaces.mjs, which prefixes every line with its workspace.
// scripts/vitest-job-log.test.mjs checks these names against the workflow.
export const VITEST_JOBS = Object.freeze([
  { name: "Static Script Tests", step: "Run static script tests", workspaces: false },
  { name: "Unit Tests", step: "Run non-DB tests", workspaces: true },
  { name: "Canonical Proof Sets", step: "Execute exact canonical proof paths", workspaces: false },
  { name: "DB Profile Tests", step: "Run DB-profile tests", workspaces: true },
]);

const MAX_NAME_LENGTH = 300;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/gu;

export function findVitestJob(jobName) {
  return VITEST_JOBS.find(({ name }) => jobName === name || String(jobName).startsWith(`${name} (`));
}

// Reads the failed tests from one failed job's log. Vitest prints "Failed Tests N" and then a FAIL line per
// failure, so the count shows when a name is blank, shared by two failures, or missing from a cut log.
export function readVitestFailures(log, { workspaces }) {
  const sections = [];
  const open = new Map();
  let failedWorkspaces = [];
  let ended = false;
  for (const raw of String(log).split("\n")) {
    if (!/FAIL|Failed |##\[error\]/u.test(raw)) continue;
    const line = raw.replace(ANSI, "").trimEnd().replace(/^\S+ /u, "");
    if (line.startsWith("##[error]Process completed with exit code ")) ended = true;
    if (workspaces && line.startsWith("Failed workspaces: ")) {
      failedWorkspaces = line.match(/@chase-sets\/[a-z0-9-]+/gu) ?? [];
    }
    const [, workspace = "", text] = /^(?:\[(@chase-sets\/[a-z0-9-]+)\] )?(.*)$/u.exec(line) ?? [];
    if (text === undefined || Boolean(workspace) !== workspaces) continue;
    const header = /^⎯+ Failed (?:Suites|Tests) (\d+) ⎯+$/u.exec(text);
    if (header) {
      const section = { workspace, expected: Number(header[1]), names: new Set() };
      sections.push(section);
      open.set(workspace, section);
      continue;
    }
    const name = /^ FAIL {2}(.*)$/u.exec(text)?.[1].trim();
    if (name && !/ >(?: +>|$)/u.test(name)) open.get(workspace)?.names.add(name.slice(0, MAX_NAME_LENGTH));
  }

  const gaps = ended ? [] : ["log-incomplete"];
  for (const { workspace, expected, names } of sections) {
    if (names.size !== expected) gaps.push(`${workspace || "scripts"}-named-${names.size}-of-${expected}-failures`);
  }
  if (sections.length === 0) gaps.push("no-failed-test-named");
  else {
    for (const workspace of new Set(failedWorkspaces)) {
      if (!open.has(workspace)) gaps.push(`${workspace}-named-no-failed-test`);
    }
    if (workspaces && failedWorkspaces.length === 0) gaps.push("failed-workspaces-not-listed");
  }
  const failures = new Map();
  for (const { workspace, names } of sections) {
    for (const name of names) failures.set(`${workspace} ${name}`.trim(), { workspace, name });
  }
  return { failures: [...failures.values()], gaps };
}
