import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = (name) => parse(readFileSync(resolve(".github/workflows", name), "utf8"));
const step = workflow("platform-staging-advisory-evidence.yml").jobs["staging-advisory-evidence"].steps.find(
  (candidate) => candidate.id === "marketplace_e2e",
);
const keptSpecsScript = readFileSync(resolve("scripts/staging-kept-specs.sh"), "utf8");
const domains = { admin_domain: "a.example", marketplace_domains: ["m.example"], landing_domain: "l.example" };

// The invocation each Corten browser gate in platform-pr.yml makes, as the advisory must repeat it: the
// gate's system flag, its ordered spec list and its desktop project, reported as JSON. The advisory adds
// its progress reporter, so a list stopped by its budget still shows what ran, and an output directory of
// its own, because a Playwright run empties the directory the previous list wrote its evidence to.
function keptSpecGateInvocations() {
  const gates = [
    ["corten-marketplace", "marketplace-chromium", "Run the kept marketplace specs against the Corten marketplace"],
    ["corten-admin", "admin-web-chromium", "Run the kept admin specs against the Corten admin"],
    ["corten-public", "public-web-chromium", "Run the kept public specs against the Corten public app"],
  ];
  const steps = Object.values(workflow("platform-pr.yml").jobs).flatMap((job) => job.steps ?? []);
  return gates.map(([system, project, name]) => {
    const matches = steps.filter((step) => step.name === name);
    expect(matches, name).toHaveLength(1);
    const [gate] = matches;
    expect(gate.env?.CHASE_SETS_BROWSER_E2E_SYSTEM, name).toBe(system);
    expect(gate.run, name).toContain(`--project=${project}`);
    const specs = [...gate.run.matchAll(/^\s+(deployables\/\S+\.spec\.ts)(?:\s+\\)?$/gmu)].map(([, path]) => path);
    return [
      system,
      "exec",
      "playwright",
      "test",
      ...specs,
      `--project=${project}`,
      `--output=artifacts/playwright/test-results/${system}`,
      "--reporter=json,./scripts/lib/playwright-progress-reporter.ts",
    ];
  });
}

// Runs the workflow step in a stand-in release checkout that holds neither script, with `script` as the workflow
// commit's copy. A stub pnpm records each Playwright invocation and, per system, passes, fails one test with
// page text in its error and page snapshot, or exits before writing a report.
function runStep({
  script = keptSpecsScript,
  modes = {},
  marker = "SYNTHETIC_MARKER",
  outputs = domains,
  env: extra,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "advisory-kept-specs-"));
  try {
    const bin = join(root, "bin");
    const commit = join(root, "workflow-commit");
    const checkout = join(root, "checkout");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(commit, "scripts"), { recursive: true });
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(join(commit, "scripts", "staging-kept-specs.sh"), script);
    cpSync(resolve("scripts/staging-kept-spec-report.mjs"), join(commit, "scripts", "staging-kept-spec-report.mjs"));
    writeFileSync(
      join(checkout, "scripts", "validate-responsive-evidence-artifacts.mjs"),
      `import { writeFileSync } from "node:fs";
const env = Object.entries(process.env).filter(([name]) => name.startsWith("RESPONSIVE_EVIDENCE_"));
writeFileSync(process.env.STUB_EVIDENCE, JSON.stringify({ args: process.argv.slice(2), env: Object.fromEntries(env) }));
`,
    );
    const evidence = join(root, "evidence.json");
    const hosts = join(root, "hosts.json");
    const calls = join(root, "calls.jsonl");
    writeFileSync(
      join(bin, "stub-playwright.mjs"),
      String.raw`import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const system = process.env.CHASE_SETS_BROWSER_E2E_SYSTEM;
appendFileSync(process.env.STUB_CALLS, JSON.stringify([system, ...args]) + "\n");
const { ADMIN_WEB_URL, MARKETPLACE_WEB_URL, PUBLIC_WEB_URL } = process.env;
writeFileSync(process.env.STUB_HOSTS, JSON.stringify({ ADMIN_WEB_URL, MARKETPLACE_WEB_URL, PUBLIC_WEB_URL }));
const marker = process.env.STUB_MARKER;
// Playwright's own console reporter (added automatically under CI) prints failure details on both streams.
process.stdout.write("Received: " + marker + "\n  getByText('" + marker + "')\n");
process.stderr.write("Error: " + marker + "\n");
const mode = JSON.parse(process.env.STUB_MODES)[system] ?? "pass";
if (mode === "early") process.exit(42);
// A list that never finishes, as a hung browser run does: only its budget's timeout ends it. Its
// progress file shows one passed test, one that failed on every attempt and one still running.
if (mode === "hang") {
  const progress = (entry) => appendFileSync(process.env.PLAYWRIGHT_PROGRESS_FILE, JSON.stringify(entry) + "\n");
  const keys = "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts";
  const sessions = "deployables/corten-pilot/e2e/admin/access-sessions.spec.ts";
  const at = (id, file, line, title) => ({ id, file, line, title });
  progress({ event: "begin", ...at("a1-lists", keys, 20, "API keys > lists keys"), retry: 0 });
  progress({ event: "end", ...at("a1-lists", keys, 20, "API keys > lists keys"), retry: 0, status: "passed", durationMs: 2400 });
  for (const retry of [0, 1, 2]) {
    progress({ event: "begin", ...at("a1-revokes", keys, 30, "API keys > revokes a key"), retry });
    progress({ event: "end", ...at("a1-revokes", keys, 30, "API keys > revokes a key"), retry, status: "timedOut", durationMs: 30000 });
  }
  progress({ event: "begin", ...at("a1-unlisted", marker + ".ts", 1, marker), retry: 0 });
  // A title is never printed, even for a listed spec: it could carry workflow commands or page text.
  progress({ event: "begin", ...at("a1-hostile", keys, 40, "\n::error::" + marker), retry: 0 });
  progress({ event: "end", ...at("a1-hostile", keys, 40, "\n::error::" + marker), retry: 0, status: "failed", durationMs: 1000 });
  // Two tests generated at one source line stay apart by id: one finished, one still running.
  progress({ event: "begin", ...at("a1-loop-a", keys, 50, "API keys > variant a"), retry: 0 });
  progress({ event: "end", ...at("a1-loop-a", keys, 50, "API keys > variant a"), retry: 0, status: "passed", durationMs: 500 });
  progress({ event: "begin", ...at("a1-loop-b", keys, 50, "API keys > variant b"), retry: 0 });
  // An entry without a usable id is ignored.
  progress({ event: "end", ...at("bad id\n" + marker, keys, 50, "x"), retry: 0, status: "failed", durationMs: 1 });
  appendFileSync(process.env.PLAYWRIGHT_PROGRESS_FILE, "{not json " + marker + "\n");
  progress({ event: "begin", ...at("a1-sessions", sessions, 12, "Sessions > signs out other devices"), retry: 0 });
}
if (mode === "hang") setInterval(() => {}, 1000);
if (mode === "hang") await new Promise(() => {});
const project = (args.find((arg) => arg.startsWith("--project=")) ?? "").slice("--project=".length);
const spec = "deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts";
mkdirSync("artifacts/playwright/test-results/api-keys", { recursive: true });
writeFileSync("artifacts/playwright/test-results/api-keys/error-context.md", "# Page snapshot\n- text: " + marker + "\n");
if (mode === "truncated") {
  writeFileSync(
    process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
    '{"stats":{"expected":0},"suites":[{"title":"' + spec + '","specs":[{"tests":[{"results":[{"errors":[{"message":"Received: ' + marker,
  );
  process.exit(1);
}
const failure = (message, file = join(process.cwd(), spec), line = 39) => {
  const error = {
    message,
    stack: "Error: " + marker,
    snippet: "  39 | await expect(page).toHaveText('" + marker + "')",
    location: { file, line, column: 5 },
  };
  const attempt = { status: "failed", errors: [error], error, stdout: [{ text: marker }] };
  return [attempt, attempt, attempt];
};
const failures = {
  fail: [failure("Error: expect(locator).toHaveText(expected) failed " + marker + "\n\nExpected: anything\nReceived: " + marker)],
  probes: [
    failure("Error: page.goto: net::ERR_" + marker),
    failure("Error: page." + marker + ": Timeout 10ms exceeded"),
    failure("Error: expect(locator)." + marker + "(expected)"),
    failure("Error: " + marker, join(process.cwd(), marker + ".ts"), 7),
  ],
}[mode] ?? [];
writeFileSync(
  process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
  JSON.stringify({
    stats: { expected: failures.length ? 0 : 1, unexpected: failures.length, flaky: 0, skipped: 0, duration: 4000 },
    errors: failures.length ? [{ message: marker, location: { file: join(process.cwd(), marker + ".ts"), line: 1 } }] : [],
    suites: [
      {
        title: spec,
        file: spec,
        suites: [
          {
            title: "API keys",
            file: spec,
            specs: (failures.length ? failures : [null]).map((results, index) => ({
              title: "shows a created key once " + index,
              file: spec,
              line: 20 + index,
              tests: [
                {
                  projectName: project,
                  status: results ? "unexpected" : "expected",
                  results: results ?? [{ status: "passed", errors: [] }],
                },
              ],
            })),
          },
        ],
      },
    ],
  }),
);
process.exit(failures.length ? 1 : 0);
`,
    );
    writeFileSync(join(bin, "pnpm"), '#!/usr/bin/env bash\nexec node "$(dirname "$0")/stub-playwright.mjs" "$@"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(bin, "git"),
      '#!/usr/bin/env bash\ncase "$1 $2" in\n  "rev-parse --verify") printf "synthetic-tree\\n" ;;\n  "show -s") printf "synthetic-base\\n" ;;\n  "archive $GITHUB_SHA") shift 2; exec tar -c -C "$STUB_COMMIT" "$@" ;;\n  *) exit 1 ;;\nesac\n',
      { mode: 0o755 },
    );
    // Only the applied release's Terraform root has outputs.
    writeFileSync(
      join(bin, "terraform"),
      `#!/usr/bin/env bash
[ "$1 $2" = "-chdir=infrastructure/digitalocean/platform output" ] || exit 1
node -e 'const value = JSON.parse(process.env.STUB_OUTPUTS)[process.argv[2]]; process.stdout.write(process.argv[1] === "-json" ? JSON.stringify(value) : value)' -- "$3" "$4"
`,
      { mode: 0o755 },
    );
    const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
    const env = { ...process.env };
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = [bin, process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin" : "", env[pathKey]]
      .filter(Boolean)
      .join(process.platform === "win32" ? ";" : ":");
    const result = spawnSync(bash, ["-c", step.run], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        ...env,
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "synthetic-password",
        RUNNER_TEMP: root.replaceAll("\\", "/"),
        RELEASE_COMMIT: "a".repeat(40),
        GITHUB_SHA: "b".repeat(40),
        GITHUB_WORKSPACE: checkout,
        STUB_COMMIT: commit.replaceAll("\\", "/"),
        STUB_OUTPUTS: JSON.stringify(outputs),
        STUB_CALLS: calls,
        STUB_HOSTS: hosts,
        STUB_EVIDENCE: evidence,
        STUB_MODES: JSON.stringify(modes),
        STUB_MARKER: marker,
        ...extra,
      },
    });
    return {
      status: result.status,
      output: String(result.stdout) + String(result.stderr),
      hosts: existsSync(hosts) ? JSON.parse(readFileSync(hosts, "utf8")) : null,
      evidence: existsSync(evidence) ? JSON.parse(readFileSync(evidence, "utf8")) : null,
      calls: existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("staging kept specs", () => {
  it("runs each staging host's exact kept Corten spec list under its Corten gate's system flag", () => {
    const expected = keptSpecGateInvocations();
    expect(expected.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    const result = runStep();
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("SYNTHETIC_MARKER");
    expect(result.calls).toEqual(expected);
    // The evidence check reads exactly the directories the three lists wrote, bound to the release commit.
    expect(result.evidence.args).toEqual([
      "--prepare-hosted-artifact",
      "--suite-batch=staging-advisory",
      ...expected.map((call) =>
        call.find((arg) => arg.startsWith("--output=")).replace("--output=", "--artifact-root="),
      ),
    ]);
    const reports = result.evidence.env.RESPONSIVE_EVIDENCE_PRODUCER_REPORTS;
    expect([...reports.matchAll(/\/staging-kept-specs\/([\w-]+)\.json(?=:|$)/gu)].map(([, system]) => system)).toEqual(
      expected.map(([system]) => system),
    );
    expect(result.evidence.env).toMatchObject({
      RESPONSIVE_EVIDENCE_PRODUCER_OUTCOME: "success",
      RESPONSIVE_EVIDENCE_SOURCE_HEAD_SHA: "a".repeat(40),
      RESPONSIVE_EVIDENCE_CHECKOUT_SHA: "a".repeat(40),
      RESPONSIVE_EVIDENCE_CHECKOUT_TREE_SHA: "synthetic-tree",
      RESPONSIVE_EVIDENCE_CHECKOUT_PARENTS: "synthetic-base",
      RESPONSIVE_EVIDENCE_EXECUTED_BASE_SHA: "synthetic-base",
      RESPONSIVE_EVIDENCE_JOB_INDEX: "0",
    });
    // Without PUBLIC_WEB_URL the public-web project is absent and its coverage would disappear silently.
    expect(result.hosts).toEqual({
      ADMIN_WEB_URL: "https://a.example",
      MARKETPLACE_WEB_URL: "https://m.example",
      PUBLIC_WEB_URL: "https://l.example",
    });
    expect(keptSpecsScript).not.toContain("test:e2e:deployed");

    // Each mutation must change the invocations the stubbed step actually makes.
    const firstAdminSpec = "deployables/corten-pilot/e2e/admin/access-account-badges.spec.ts";
    const lastAdminSpec = "deployables/corten-pilot/e2e/admin/support-requests.spec.ts";
    const mutations = {
      "appended spec": keptSpecsScript.replace(
        lastAdminSpec + "\n",
        lastAdminSpec + " \\\n  deployables/admin-web/e2e/ink-foil-visual-identity.evidence.spec.ts\n",
      ),
      "dropped spec": keptSpecsScript.replace("  deployables/corten-pilot/e2e/admin/growth-promo-bar.spec.ts \\\n", ""),
      "missing continuation": keptSpecsScript.replace(firstAdminSpec + " \\\n", firstAdminSpec + "\n"),
      "extra project": keptSpecsScript.replace(
        '--project="$project" \\\n',
        '--project="$project" --project=admin-web-tablet \\\n',
      ),
      "shared output directory": keptSpecsScript.replace("test-results/${system}", "test-results"),
      "dropped progress reporter": keptSpecsScript.replace(
        "--reporter=json,./scripts/lib/playwright-progress-reporter.ts",
        "--reporter=json",
      ),
      "wrong system flag": keptSpecsScript.replace(
        "run_kept_specs corten-public ",
        "run_kept_specs corten-marketplace ",
      ),
      "wrong project": keptSpecsScript.replace(
        "run_kept_specs corten-admin admin-web-chromium",
        "run_kept_specs corten-admin admin-web-tablet",
      ),
      "duplicated list": keptSpecsScript.replace(
        "run_kept_specs corten-public public-web-chromium",
        "run_kept_specs corten-public public-web-chromium deployables/corten-pilot/e2e/public/privacy-policy.spec.ts\nrun_kept_specs corten-public public-web-chromium",
      ),
    };
    for (const [label, mutated] of Object.entries(mutations)) {
      expect(mutated, label).not.toBe(keptSpecsScript);
      expect(runStep({ script: mutated }).calls, label).not.toEqual(expected);
    }
  }, 90_000);

  // Actionlint runs ShellCheck on inline workflow steps only, so this script runs it here. Hosted runners have it.
  it.skipIf(!process.env.CI && spawnSync("shellcheck", ["--version"]).status !== 0)("passes ShellCheck", () => {
    const result = spawnSync("shellcheck", ["--shell=bash", "scripts/staging-kept-specs.sh"], { encoding: "utf8" });
    expect(result.status, result.stdout).toBe(0);
  });

  it.each(["PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_PASSWORD"])("runs no list without %s", (name) => {
    const result = runStep({ env: { [name]: "" } });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.output).toContain(
      `credentials-not-threaded: staging marketplace E2E missing required trust inputs: ${name}\n`,
    );
  });

  it.each([
    ["admin", { admin_domain: "" }],
    ["marketplace", { marketplace_domains: [] }],
    ["landing", { landing_domain: "" }],
  ])("runs no list when Terraform has no %s domain", (_name, missing) => {
    const result = runStep({ outputs: { ...domains, ...missing } });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.output).toContain(
      "Required staging admin, marketplace, or landing domain was not present in Terraform outputs.",
    );
  });

  it("bounds the native Discovery wait and every list inside the step's timeout", () => {
    const wait = keptSpecsScript.indexOf(
      "timeout --kill-after=5s 130s node ./scripts/guest-buy-now-freshness-probe.mjs",
    );
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThan(keptSpecsScript.indexOf("run_kept_specs corten-marketplace "));
    expect(keptSpecsScript).toContain("--convergence-budget-ms 120000");
    expect(keptSpecsScript).toContain(
      '--convergence-projection-names "discovery-category-projection,discovery-search-item-projection"',
    );
    expect(keptSpecsScript).toContain('--out "$native_gate" >/dev/null 2>&1 || native_status=$?');
    // A timeout kill is reported as an unfinished wait, not as a wait that could not run.
    expect(keptSpecsScript).toContain('if [ "$native_status" -eq 124 ] || [ "$native_status" -eq 137 ]; then');
    expect(keptSpecsScript).toContain('timeout --kill-after=10s "${budget}s"');
    expect(keptSpecsScript).toContain(
      "declare -A list_budget_seconds=([corten-marketplace]=180 [corten-admin]=420 [corten-public]=120)",
    );
    expect(130 + 5 + (180 + 10) + (420 + 10) + (120 + 10)).toBeLessThan(step["timeout-minutes"] * 60 - 60);
  });

  it("reports a failed staging list by test and location without printing page text or error bodies", () => {
    const marker = "key_SYNTHETIC_REVIEW_NOT_A_CREDENTIAL";
    const result = runStep({
      modes: { "corten-admin": "fail" },
      marker,
    });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    // The stub prints the marker on both Playwright streams in every list, as its console reporter would.
    expect(result.output).not.toContain(marker);
    expect(result.output).toContain("corten-admin: 0 passed, 1 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output).toContain(
      "failed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:20 [admin-web-chromium] API keys > shows a created key once 0: failed after 3 attempt(s); assertion at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
    );
    expect(result.output).toContain("  run error: other at location withheld");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  });

  it("prints fixed error categories and withholds error text and untrusted locations", () => {
    const marker = "SYNTHETIC_TOKEN_NOT_A_KEY";
    const result = runStep({ modes: { "corten-admin": "probes" }, marker });
    expect(result.status).toBe(1);
    expect(result.output).not.toContain(marker);
    const failed = result.output.split("\n").filter((line) => line.startsWith("  failed "));
    expect(failed.map((line) => line.slice(line.indexOf("; ") + 2))).toEqual([
      "network-error at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "action-timeout at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "assertion at deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:39",
      "other at location withheld",
    ]);
  });

  it("prints a fixed line for a truncated report and keeps running the remaining lists", () => {
    const marker = "SYNTHETIC_TOKEN_NOT_A_KEY";
    const result = runStep({ modes: { "corten-admin": "truncated" }, marker });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(result.output).not.toContain(marker);
    expect(result.output).toContain("corten-admin: the Playwright report was unreadable; details withheld.");
    expect(result.output).toContain("corten-public: 1 passed, 0 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  });
  it("stops a hung list at its own budget and still runs the lists after it in theirs", () => {
    const script = keptSpecsScript.replace("[corten-admin]=420", "[corten-admin]=2");
    expect(script).not.toBe(keptSpecsScript);
    const result = runStep({ script, modes: { "corten-admin": "hang" } });
    expect(result.status).toBe(1);
    expect(result.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(result.output).toContain("corten-admin: no Playwright report");
    expect(result.output).toContain("  before it ended: 4 finished (2 passed, 2 not passed, 0 skipped)");
    expect(result.output).toContain(
      "  unfinished deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:50: attempt 1 was running",
    );
    expect(result.output).not.toContain("a1-");
    expect(result.output).toContain(
      "  not passed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:30: timedOut after 3 attempt(s), 90s",
    );
    expect(result.output).toContain(
      "  not passed deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts:40: failed after 1 attempt(s), 1s",
    );
    expect(result.output).toContain(
      "  unfinished deployables/corten-pilot/e2e/admin/access-sessions.spec.ts:12: attempt 1 was running",
    );
    expect(result.output).not.toContain("API keys");
    expect(result.output).not.toContain("Sessions >");
    expect(result.output).not.toContain("SYNTHETIC_MARKER");
    expect(result.output).toContain("corten-public: 1 passed, 0 failed, 0 flaky, 0 skipped in 4s");
    expect(result.output).not.toContain("did not start");
    expect(result.output.match(/::error::Staging kept browser specs failed: corten-admin\n/g)).toHaveLength(1);
  }, 90_000);

  it("keeps running the remaining staging lists when a list ends before writing its report", () => {
    const early = runStep({ modes: { "corten-marketplace": "early" } });
    expect(early.status).toBe(1);
    expect(early.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(early.output).toContain("corten-marketplace: no Playwright report");
    expect(early.output).not.toContain("SYNTHETIC_MARKER");
    expect(early.output.match(/::error::Staging kept browser specs failed: corten-marketplace\n/g)).toHaveLength(1);

    // A failed list's report and results stay with it; a later list that ends early reports only itself.
    const stale = runStep({
      modes: { "corten-marketplace": "fail", "corten-admin": "early" },
      marker: "SYNTHETIC_PAGE_TEXT",
    });
    expect(stale.status).toBe(1);
    expect(stale.calls.map(([system]) => system)).toEqual(["corten-marketplace", "corten-admin", "corten-public"]);
    expect(stale.output).toContain("corten-admin: no Playwright report");
    expect(stale.output.match(/  failed /g)).toHaveLength(1);
    expect(stale.output).not.toContain("SYNTHETIC_PAGE_TEXT");
    expect(
      stale.output.match(/::error::Staging kept browser specs failed: corten-marketplace corten-admin\n/g),
    ).toHaveLength(1);
  });
});
