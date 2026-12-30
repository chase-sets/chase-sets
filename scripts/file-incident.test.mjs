import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const script = "scripts/file-incident.sh";
const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";
const enabledBug = { name: "Bug", is_enabled: true };

const steps = readdirSync(".github/workflows")
  .filter((name) => /\.ya?ml$/.test(name))
  .flatMap((name) => {
    const path = `.github/workflows/${name}`;
    return Object.values(parse(read(path)).jobs ?? {}).flatMap((job) =>
      (job.steps ?? [])
        .filter((step) => step.run?.includes("file-incident.sh"))
        .map((step) => ({ label: `${name}: ${step.name}`, job, step })),
    );
  });
const lastCommand = ({ step }) => step.run.trimEnd().split("\n").at(-1);
const filing = steps.filter((entry) => lastCommand(entry) === `bash ./${script} file "$title" "$body"`);
const closing = steps.filter((entry) => lastCommand(entry).startsWith(`bash ./${script} resolve-all `));
const asking = steps.filter(({ step }) => step.run.includes(`${script} has-open `));
const resolving = filing.filter(({ step }) => step.run.includes(`${script} resolve `));

function runStep(step, { source = read(script), returnedType, openIssue = "", env = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "file-incident-"));
  const stubs = `
    gh() {
      printf '%s\\n' "$@" >> trace
      if [[ "$1 $2" == "issue list" ]]; then printf '%s' "$SYNTHETIC_OPEN_ISSUE";
      elif [[ "$1" == api ]]; then printf '%s' "$SYNTHETIC_RETURNED_TYPE"; fi
    }
    node() { printf '%s' 'synthetic incident body'; }
    export -f gh
  `;
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, script), source);
    const result = spawnSync(bash, ["-c", `${stubs}\n${step.run}`], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        ...Object.fromEntries(Object.keys(step.env ?? {}).map((key) => [key, ""])),
        GITHUB_REPOSITORY: "synthetic/synthetic",
        RELEASE_COMMIT: "a".repeat(40),
        ADVISORY_RESULT: "failure",
        ROOT_CAUSE_SIGNATURE: "synthetic",
        SYNTHETIC_RETURNED_TYPE: returnedType?.is_enabled === true ? returnedType.name : "",
        SYNTHETIC_OPEN_ISSUE: openIssue,
        ...env,
      },
    });
    if (result.error) throw result.error;
    return { ...result, trace: read(join(root, "trace")) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("incident filing", () => {
  // A close-only branch may return 0 before it files, so the script call must be the last command.
  it("ends every step that uses the script with its call, after checking the repository out", () => {
    expect(filing.length).toBeGreaterThan(0);
    expect(closing.length).toBeGreaterThan(0);
    expect(resolving.length).toBeGreaterThan(0);
    expect(steps.filter((entry) => ![filing, closing, asking].some((known) => known.includes(entry)))).toEqual([]);
    for (const { label, job } of steps.filter((entry) => !asking.includes(entry))) {
      expect(job.steps[0].uses, label).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
      expect(job.steps[0].if, label).toBeUndefined();
    }
  });

  it.each(filing)("files a Bug and refuses any other returned type: $label", ({ step }) => {
    for (const returnedType of [
      enabledBug,
      null,
      { name: "Slice", is_enabled: true },
      { name: "Bug", is_enabled: false },
    ]) {
      const result = runStep(step, { returnedType });
      expect(result.trace).toContain("repos/synthetic/synthetic/issues\n");
      expect(result.trace).toContain("type=Bug\n");
      expect(result.trace).toContain("title=Incident: ");
      expect(result.trace).toContain("labels[]=kind:ops\n");
      expect(result.trace).toContain("labels[]=area:infrastructure\n");
      expect(result.trace).toContain(".type | select(.is_enabled == true) | .name\n");
      expect(result.status, result.stderr).toBe(returnedType === enabledBug ? 0 : 1);
      if (returnedType !== enabledBug) expect(result.stderr).toContain("ISSUE_CREATION_TYPE_MISMATCH");
    }
  });

  it.each(filing)("comments on an open incident instead of filing again: $label", ({ step }) => {
    const updated = runStep(step, { openIssue: "123" });
    expect(updated.status, updated.stderr).toBe(0);
    expect(updated.trace).toContain("issue\ncomment\n123\n");
    expect(updated.trace).not.toContain("type=Bug\n");
  });

  it.each(resolving)("resolves the incident only when one is open: $label", ({ step }) => {
    const env = { ADVISORY_RESULT: "success" };
    const closed = runStep(step, { openIssue: "123", env });
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.trace).toContain("issue\nclose\n123\n");
    expect(closed.trace).toContain(`Advisory staging evidence recovered for ${"a".repeat(40)}: `);
    const absent = runStep(step, { env });
    expect(absent.status, absent.stderr).toBe(0);
    expect(absent.trace).not.toMatch(/issue\n(?:close|comment)\n|type=Bug/);
  });

  it.each([
    [],
    ["file"],
    ["file", "title"],
    ["file", "", "body"],
    ["resolve-all", "", "body"],
    ["resolve-all", "title"],
    ["has-open", ""],
    ["has-open", "title", "body"],
    ["close", "title", "body"],
  ])("refuses incident script arguments %j before reading GitHub", (...args) => {
    const result = spawnSync(
      bash,
      ["-c", `gh() { echo called; }; export -f gh; bash ./${script} "$@"`, "probe", ...args],
      { encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "synthetic/synthetic" } },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: file-incident.sh");
  });

  it("asks before a release for the incidents its last job would close, and says unknown without an answer", () => {
    expect(asking).toHaveLength(1);
    const [{ job, step }] = asking;
    expect(job.permissions.issues).toBe("read");
    // A lookup that hangs is one without an answer, and must not hold the release.
    expect(step.run).toContain(`timeout 60 bash ./${script} has-open`);
    expect(step.run).toContain(`${script} has-open "Incident: Platform Deploy"`);
    for (const { step: close } of closing) expect(close.run).toContain('resolve-all "Incident: Platform Deploy"');
    const stubs = `
      gh() {
        [[ "$*" == *"--state open"* ]] || return 9
        while [[ "$1" != --jq ]]; do shift; done
        printf '%s' "$SYNTHETIC_ISSUES" | jq -r "$2" | tr -d '\\r'
      }
      export -f gh
    `;
    const ask = (issues) => {
      const root = mkdtempSync(join(tmpdir(), "open-incident-"));
      try {
        const output = join(root, "output");
        const result = spawnSync(bash, ["-c", `${stubs}\n${step.run}`], {
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_REPOSITORY: "synthetic/synthetic",
            GITHUB_OUTPUT: output.replaceAll("\\", "/"),
            SYNTHETIC_ISSUES: issues,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        return read(output);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    expect(ask(JSON.stringify([{ number: 1, title: "Incident: Platform Deploy unknown [c55a9ae95746]" }]))).toBe(
      "open=true\n",
    );
    expect(ask(JSON.stringify([{ number: 2, title: "Incident: Platform Deployment notes" }]))).toBe("open=false\n");
    expect(ask("[]")).toBe("open=false\n");
    expect(ask("not JSON")).toBe("open=unknown\n");
  });

  it.each(closing)("closes every open deploy incident after a release, and no other issue: $label", ({ step }) => {
    // The stand-in applies the script's own filter to the issues a title search could return.
    const stubs = `
      gh() {
        if [[ "$1 $2" == "issue list" ]]; then
          printf 'list %s\\n' "$*" >&2
          while [[ "$1" != --jq ]]; do shift; done
          printf '%s' "$SYNTHETIC_ISSUES" | jq -r "$2" | tr -d '\\r'
        else
          printf 'call %s\\n' "$*" >&2
          return "$SYNTHETIC_CLOSE_EXIT"
        fi
      }
      export -f gh
    `;
    const run = (issues, closeExit = 0) =>
      spawnSync(bash, ["-c", `${stubs}\n${step.run}`], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "synthetic/synthetic",
          RUN_URL: "https://synthetic.invalid/runs/1",
          RELEASE_COMMIT: "a".repeat(40),
          SYNTHETIC_ISSUES: JSON.stringify(issues),
          SYNTHETIC_CLOSE_EXIT: String(closeExit),
        },
      });
    const incidents = [
      { number: 1, title: "Incident: Platform Deploy unknown [c55a9ae95746]" },
      { number: 2, title: "Incident: Platform Deploy rollback failed for aaaaaaaaaaaa" },
    ];
    const others = [
      { number: 3, title: 'Explain "Incident: Platform Deploy unknown" better' },
      { number: 4, title: "Incident: Platform Deployment notes" },
      { number: 5, title: "Incident: Platform Deploy" },
    ];

    const closed = run([others[0], incidents[0], others[1], incidents[1], others[2]]);
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.stderr).toContain('--state open --search "Incident: Platform Deploy" in:title --limit 200');
    expect(closed.stderr.match(/^call .*/gm)).toEqual(
      incidents.map(
        ({ number }) =>
          `call issue close ${number} --repo synthetic/synthetic --comment Automated production deploy incident resolution.`,
      ),
    );
    expect(closed.stderr).toContain("- Resolving workflow run: https://synthetic.invalid/runs/1\n");
    expect(closed.stderr).toContain(`- Resolving release commit: ${"a".repeat(40)}\n`);

    const none = run(others);
    expect(none.status, none.stderr).toBe(0);
    expect(none.stderr).not.toContain("call ");
    const refused = run(incidents, 1);
    expect(refused.status).toBe(1);
    expect(refused.stderr.match(/^call /gm)).toHaveLength(1);
  });
});
