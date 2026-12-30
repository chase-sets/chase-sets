import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Terraform state, saved plans and `terraform show -json` output stay out of workflow artifacts; text plans may be
// published. This reads the `run` scripts of every workflow and local action, finds where they write those files, and
// refuses an upload path in the same job that can contain one.
//
// It reads scripts, it does not run them. It does not see: files written inside Node or shell scripts a step calls, a
// `cd` inside a step, output held in a shell variable, renames through commands other than cp, mv, tar, zip and gzip,
// reusable workflows as part of their caller, or files passed between jobs. Unknown values match any one path segment.
// Review those cases by hand.
const TEMP = "/runner-temp";
const WORKSPACE = "/workspace";

function expand(value, variables) {
  let text = String(value);
  for (let depth = 0; depth < 8; depth += 1) {
    const next = text
      .replace(/\$\{\{\s*runner\.temp\s*\}\}/g, TEMP)
      .replace(/\$\{\{\s*github\.workspace\s*\}\}/g, WORKSPACE)
      .replace(/\$\{\{\s*env\.(\w+)\s*\}\}/g, (_match, name) => variables.get(name) ?? "*")
      .replace(/\$\{\{.*?\}\}/g, "*")
      .replace(/\$\(\s*mktemp\b[^)]*\)/g, `${TEMP}/mktemp`)
      .replace(/\$\([^()]*\)/g, "*")
      .replace(/\$\{(\w+)[^}]*\}|\$(\w+)/g, (_match, braced, bare) => variables.get(braced ?? bare) ?? "*");
    if (next === text) break;
    text = next;
  }
  return text.replace(/["']/g, "");
}

function locate(path, base) {
  return posix.normalize(path.startsWith("/") ? path : posix.join(base, path));
}

function wildcardsMeet(left, right) {
  if (!left && !right) return true;
  if (left[0] === "*")
    return wildcardsMeet(left.slice(1), right) || (right !== "" && wildcardsMeet(left, right.slice(1)));
  if (right[0] === "*") return wildcardsMeet(right, left);
  return left !== "" && left[0] === right[0] && wildcardsMeet(left.slice(1), right.slice(1));
}

// True when `upload` can name `file` or a directory above it.
function canContain(upload, file) {
  const walk = (patterns, segments) => {
    if (patterns.length === 0) return true;
    if (segments.length === 0) return patterns.every((pattern) => pattern === "**");
    if (patterns[0] === "**") return walk(patterns.slice(1), segments) || walk(patterns, segments.slice(1));
    return wildcardsMeet(patterns[0], segments[0]) && walk(patterns.slice(1), segments.slice(1));
  };
  const split = (path) => path.split("/").filter((segment) => segment && segment !== ".");
  return walk(split(upload), split(file));
}

function privateFiles(step, inherited, defaultDirectory) {
  const script = step.run
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\\\n/g, " ")
    .replace(/\|[ \t]*\n\s*/g, "| ");
  const variables = new Map(inherited);
  for (const [name, value] of Object.entries(step.env ?? {})) variables.set(name, String(value));
  for (const [, name, value] of script.matchAll(
    /(?:^|[\s;])(?:local\s+|export\s+)?(\w+)=("(?:\$\([^)]*\)|\$(?!\()|[^"$])*"|'[^']*'|\$\([^)]*\)|[^\s;]+)/gm,
  )) {
    if (name !== "GITHUB_WORKSPACE" && name !== "RUNNER_TEMP") variables.set(name, value.replace(/^["']|["']$/g, ""));
  }
  const directory = locate(expand(step["working-directory"] ?? defaultDirectory, variables), WORKSPACE);
  const files = [];
  const add = (path, base = directory) => files.push(locate(expand(path, variables), base));
  const target = String.raw`("[^"]*"|'[^']*'|[^\s;|&)]+)`;

  for (const line of script.split("\n")) {
    if (/\bterraform\b/.test(line)) {
      const chdir = /-chdir=("[^"]*"|\S+)/.exec(line)?.[1];
      const root = chdir ? locate(expand(chdir, variables), directory) : directory;
      if (/\b(?:show\b.*\s-json|state\s+pull)\b/.test(line)) {
        for (const [, path] of line.matchAll(new RegExp(String.raw`(?<![0-9&>])>{1,2}\s*${target}`, "g"))) add(path);
        for (const [, path] of line.matchAll(new RegExp(String.raw`\|\s*tee\s+(?:-a\s+)?${target}`, "g"))) add(path);
      }
      for (const [, path] of line.matchAll(new RegExp(String.raw`\s-(?:out|state-out|backup)[= ]${target}`, "g"))) {
        add(path, root);
      }
      if (/\bapply\b/.test(line)) add("errored.tfstate", root);
    }
    const copy = /^\s*(?:cp|mv|tar|zip|gzip)\s+(.*)$/.exec(line);
    if (copy) {
      const operands = (copy[1].match(/"[^"]*"|'[^']*'|[^\s;|&]+/g) ?? []).map((operand) => expand(operand, variables));
      const isPrivate = (path) => /tfstate|tfplan$/.test(path) || files.includes(locate(path, directory));
      if (operands.some(isPrivate)) for (const operand of operands) if (!operand.startsWith("-")) add(operand);
    }
  }
  return files;
}

function uploadPaths(step, variables) {
  return String(step.with?.path ?? "")
    .split("\n")
    .map((path) => path.trim())
    .filter((path) => path && !path.startsWith("!"))
    .map((path) => locate(expand(path, variables), WORKSPACE));
}

function jobViolations(job, workflow, readAction) {
  const steps = (job.steps ?? []).flatMap((step) =>
    step.uses?.startsWith("./") ? [step, ...(readAction(step.uses)?.runs?.steps ?? [])] : [step],
  );
  const variables = new Map([
    ["GITHUB_WORKSPACE", WORKSPACE],
    ["RUNNER_TEMP", TEMP],
  ]);
  for (const env of [workflow.env, job.env]) {
    for (const [name, value] of Object.entries(env ?? {})) variables.set(name, String(value));
  }
  const defaultDirectory =
    job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ".";
  const files = new Set(
    steps.filter((step) => step.run).flatMap((step) => privateFiles(step, variables, defaultDirectory)),
  );
  const violations = [];
  for (const step of steps.filter((candidate) => candidate.uses?.startsWith("actions/upload-artifact@"))) {
    for (const path of uploadPaths(step, variables)) {
      if (/tfstate|tfplan(?:\.json)?$/.test(path)) violations.push(`${path} names Terraform state or a saved plan`);
      for (const file of files) if (canContain(path, file)) violations.push(`${path} can contain ${file}`);
    }
  }
  return violations;
}

const readYaml = (file) => parse(readFileSync(file, "utf8"));
const readAction = (uses) => {
  const [file] = globSync(`${uses}/action.{yml,yaml}`);
  return file ? readYaml(file) : null;
};

function violationsIn(document, reader = () => null) {
  const jobs = document.jobs ?? { action: { steps: document.runs?.steps } };
  return Object.entries(jobs).flatMap(([name, job]) =>
    jobViolations(job, document, reader).map((violation) => `${name}: ${violation}`),
  );
}

const upload = (path) => ({ uses: "actions/upload-artifact@pinned", with: { path } });
const job = (...steps) => ({ jobs: { plan: { steps } } });

describe("Terraform workflow artifacts", () => {
  const files = globSync([".github/workflows/*.{yml,yaml}", ".github/actions/**/action.{yml,yaml}"]);

  it("keeps Terraform state, saved plans and JSON plans out of every workflow artifact", () => {
    expect(files.length).toBeGreaterThan(50);
    const violations = files.flatMap((file) =>
      violationsIn(readYaml(file), readAction).map((violation) => `${file} ${violation}`),
    );
    expect(violations).toEqual([]);
  });

  it.each([
    ["a state file by name", [upload("out/errored.tfstate")]],
    [
      "a directory that receives JSON plans",
      [
        {
          run: 'root="${GITHUB_WORKSPACE}/artifacts/plans"\nterraform -chdir="$dir" show -json "x.tfplan"  > "$root/${name}-plan.json"',
        },
        upload("artifacts/plans/*"),
      ],
    ],
    [
      "archived pulled state",
      [
        { run: 'terraform state pull > "$RUNNER_TEMP/a.tfstate"\ntar -czf out/a.tar.gz -C "$RUNNER_TEMP" a.tfstate' },
        upload("out"),
      ],
    ],
    [
      "state archived into the workspace from a module directory",
      [
        {
          "working-directory": "infra/module",
          run: 'out="${GITHUB_WORKSPACE}/artifacts/archives"\ntar -czf "${out}/a.tar.gz" \\\n  -C "$RUNNER_TEMP" a.tfstate',
        },
        upload("artifacts/archives"),
      ],
    ],
    [
      "a copied JSON plan",
      [
        { run: 'plan="$(mktemp)"\nterraform show -json tfplan > "$plan"\ncp "$plan" out/review.json' },
        upload("out/**"),
      ],
    ],
    [
      "a saved plan in the working directory",
      [{ "working-directory": "infra", run: "terraform plan \\\n  -out=saved" }, upload("infra/saved")],
    ],
    [
      "the directory where apply runs",
      [{ "working-directory": "infra", run: "terraform apply saved" }, upload("infra")],
    ],
    ["JSON output written through tee", [{ run: "terraform show -json saved | tee out/p.json" }, upload("out/")]],
    [
      "JSON output piped to a command on the next line",
      [
        { run: 'if ! terraform show -json saved 2>show.log |\n  jq . >"out/p.json"; then\n  exit 1\nfi' },
        upload("out"),
      ],
    ],
    [
      "JSON output piped past a comment to tee",
      [{ run: "terraform show -json saved |\n  # keep a copy |\n  tee out/p.json" }, upload("out")],
    ],
    [
      "a runner temp directory that holds state",
      [{ run: "terraform state pull >${RUNNER_TEMP}/s/state 2>/dev/null" }, upload("${{ runner.temp }}/s")],
    ],
  ])("refuses %s", (_name, steps) => {
    expect(violationsIn(job(...steps))).not.toEqual([]);
  });

  it("sees files that a local action writes", () => {
    const action = { runs: { steps: [{ run: "terraform state pull > out/state.json" }] } };
    expect(violationsIn(job({ uses: "./.github/actions/x" }, upload("out")), () => action)).not.toEqual([]);
  });

  it("allows redacted text plans beside JSON kept in runner temp", () => {
    const run = [
      'plan_json="${RUNNER_TEMP}/plan.json"',
      "terraform show -no-color tfplan > out/plan.txt",
      'terraform show -json tfplan > "$plan_json"',
      'node inspect.mjs "$plan_json" > out/delete-set.txt',
    ].join("\n");
    expect(violationsIn(job({ run }, upload("out/*.txt")))).toEqual([]);
  });
});
