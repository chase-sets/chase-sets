import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { productionRollbackTarget } from "./production-rollback-target.mjs";

const script = "scripts/production-rollback-target.mjs";
const workflow = parse(readFileSync(".github/workflows/platform-production.yml", "utf8"));
const job = workflow.jobs["deploy-production"];
const step = (name) => job.steps.find((candidate) => candidate.name === name);
const checkStep = step("Check production rollback target");
const captureStep = step("Capture production rollback target");

const commit = "a".repeat(40);
const digest = `sha256:${"1".repeat(64)}`;
const image = "registry.digitalocean.com/chase-sets/chase-sets-platform";
const tag = "release-20300102000000-bbbb";
const index = '{"schemaVersion":2,\n  "manifests":[]}';
const receiptPath = "artifacts/release-health/production-rollback-target-failure.json";
const settings = {
  PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
  CHASE_SETS_KUBERNETES_NAMESPACE: "production",
  CHASE_SETS_HELM_RELEASE: "platform",
};

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rollback-target-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Runs the script against answers by command prefix; an answer is stdout, or an object with the exit and output. */
function prove(mode, { env = {}, answers = {} } = {}) {
  const calls = [];
  const replies = {
    "git rev-parse": `${commit}\n`,
    "git tag": `${tag}\nrelease-20300101000000-cccc\n`,
    "doctl registry get": "chase-sets\n",
    [`docker buildx imagetools inspect ${image}:`]: `${digest}\n`,
    [`docker buildx imagetools inspect ${image}@`]: `${index}\n`,
    ...answers,
  };
  const run = (command, args, options) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    expect(options.cwd).toBe(root);
    const reply = Object.entries(replies).find(([prefix]) => call.startsWith(prefix))?.[1] ?? "";
    return { exit: 0, stdout: "", stderr: "", ...(typeof reply === "string" ? { stdout: reply } : reply) };
  };
  const given = { ...settings, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output"), ...env };
  const result = { calls };
  try {
    result.outputs = productionRollbackTarget(mode, given, { root, run });
  } catch (error) {
    result.error = error.message;
  }
  if (existsSync(join(root, receiptPath))) result.receipt = JSON.parse(readFileSync(join(root, receiptPath), "utf8"));
  return result;
}

const capture = (output) =>
  [
    "node ./scripts/platform-kubernetes-deployment.mjs capture-rollback-target",
    "--registry-name=chase-sets --repository=chase-sets-platform",
    `--tag=${commit} --digest=${digest} --index-manifest=${join(root, "production-rollback-index.json")}`,
    `--platform=linux/amd64 --last-known-good-commit=${commit} --release-tag=${tag}`,
    "--namespace=production --release=platform",
    ...output,
  ].join(" ");

describe("production rollback target", () => {
  it("captures the marker's newest release, its image and its Helm revision", () => {
    const result = prove("capture");
    expect(result.error).toBeUndefined();
    expect(result.outputs).toEqual({
      image_exists: "true",
      smoke_verified: "true",
      last_known_good_commit: commit,
      rollback_release_tag: tag,
    });
    expect(result.calls).toEqual([
      "git fetch origin refs/heads/production --tags",
      "git rev-parse refs/remotes/origin/production",
      `git tag --points-at ${commit} --list release-*`,
      "doctl registry get --format Name --no-header",
      "doctl registry login --expiry-seconds 3600",
      `docker buildx imagetools inspect ${image}:${tag} --format {{.Manifest.Digest}}`,
      `docker buildx imagetools inspect ${image}@${digest} --raw`,
      capture([
        "--out=artifacts/release-health/production-rollback-target.json",
        `--github-output=${join(root, "output")}`,
      ]),
    ]);
    // The deployment tool compares this file's hash with the digest, so it must hold the registry's exact bytes.
    expect(readFileSync(join(root, "production-rollback-index.json"), "utf8")).toBe(index);
    expect(result.receipt).toBeUndefined();
  });

  it("asks the same questions in a check, without a record", () => {
    const captured = prove("capture");
    const checked = prove("check");
    expect(checked.outputs).toEqual(captured.outputs);
    expect(checked.calls.slice(0, -1)).toEqual(captured.calls.slice(0, -1));
    expect(checked.calls.at(-1)).toBe(capture(["--check-only"]));
  });

  it("reads the marker from the branch when tags share its name", () => {
    const origin = join(root, "origin");
    const workspace = join(root, "workspace");
    const git = (cwd, ...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const release = (name) => {
      git(origin, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", name);
      git(origin, "tag", name);
      return git(origin, "rev-parse", "HEAD");
    };
    mkdirSync(origin);
    git(origin, "init", "--quiet", "--initial-branch=production");
    const older = release("release-20300101000000-aaaa");
    git(root, "clone", "--quiet", origin, workspace);
    const served = release(tag);
    git(origin, "tag", "production", older);
    git(workspace, "tag", "origin/production", older);

    const run = (command, args, options) => {
      if (command === "git") return { exit: 0, stdout: `${git(options.cwd, ...args)}\n`, stderr: "" };
      const call = [command, ...args].join(" ");
      const stdout = call.startsWith("doctl registry get") ? "chase-sets\n" : call.endsWith("--raw") ? index : digest;
      return { exit: 0, stdout, stderr: "" };
    };
    const env = { ...settings, RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output") };
    expect(productionRollbackTarget("capture", env, { root: workspace, run })).toMatchObject({
      last_known_good_commit: served,
      rollback_release_tag: tag,
    });
  });

  const before = "rollback target capture failed before mutation";
  const failed = { exit: 1 };
  it.each([
    [
      "the marker can't be fetched",
      { "git fetch": failed },
      /^git fetch origin refs\/heads\/production failed \(1\)\.$/,
      before,
    ],
    ["the marker can't be read", { "git rev-parse": failed }, /^git rev-parse .* failed \(1\)\.$/, before],
    [
      "the marker has no release tag",
      { "git tag": "\n" },
      /has no release-\* tag/,
      "production marker has no release tag",
    ],
    ["there is no registry", { "doctl registry get": failed }, /Container Registry does not exist/, before],
    ["the registry refuses the login", { "doctl registry login": failed }, /^doctl registry login .* failed/, before],
    [
      "the release image is gone",
      { [`docker buildx imagetools inspect ${image}:`]: failed },
      /^docker buildx imagetools inspect failed \(1\)\.$/,
      before,
    ],
    [
      "the image has no digest",
      { [`docker buildx imagetools inspect ${image}:`]: "<no value>\n" },
      /did not resolve to an immutable sha256 digest/,
      before,
    ],
    [
      "the image index can't be read",
      { [`docker buildx imagetools inspect ${image}@`]: failed },
      /^docker buildx imagetools inspect failed \(1\)\.$/,
      before,
    ],
    [
      "Helm serves another release",
      { "node ": { exit: 1, stderr: 'Helm revision 7 tag "b" does not match captured rollback identity "a".' } },
      /^Production rollback target capture refused: rollback identity mismatch\.$/,
      "rollback identity mismatch",
    ],
    [
      "the capture fails for another reason",
      { "node ": { exit: 1, stderr: "connection to 192.0.2.1 refused" } },
      /^Production rollback target capture failed; refusing production mutation\.$/,
      "rollback target capture failed",
    ],
  ])("refuses in both modes when %s", (_name, answers, message, receipt) => {
    for (const mode of ["check", "capture"]) {
      const result = prove(mode, { answers });
      expect(result.outputs, mode).toBeUndefined();
      expect(result.error, mode).toMatch(message);
      expect(result.receipt, mode).toEqual({
        schemaVersion: "platform-deploy-step-failure/v1",
        phase: "production-marker",
        message: receipt,
      });
      if (!result.calls.at(-1).startsWith("node ")) {
        expect(
          result.calls.some((call) => call.startsWith("node ")),
          mode,
        ).toBe(false);
      }
    }
  });

  it.each([...Object.keys(settings), "RUNNER_TEMP", "GITHUB_OUTPUT"])("runs nothing without %s", (name) => {
    const result = prove("capture", { env: { [name]: "" } });
    expect(result.error).toBe(`${name} is required.`);
    expect(result.calls).toEqual([]);
    expect(result.receipt.message).toBe(before);
  });

  it("knows only its two modes", () => {
    expect(prove("repair").error).toMatch(/^Usage: /);
    expect(() => productionRollbackTarget("check", settings)).toThrow(/^Usage: /);
  });
});

describe("the production rollback target steps", () => {
  it("checks before the restore point and captures directly before Terraform apply", () => {
    const position = (name) => job.steps.findIndex((candidate) => candidate.name === name);
    const check = position("Check production rollback target");
    expect(check).toBeGreaterThan(position("Configure production marker recovery context"));
    expect(check).toBe(position("Create production database restore point") - 1);
    expect(position("Capture production rollback target")).toBe(position("Terraform apply") - 1);
    // A retry's marker may still need the repair that the capture step makes first.
    expect(checkStep.if).toBe("env.SHOULD_DEPLOY != 'false' && env.PRODUCTION_MARKER_RETRY_ATTEMPT == 'false'");
    expect(captureStep.if).toBe("env.SHOULD_DEPLOY != 'false'");
    expect(Object.keys(checkStep.env)).toEqual(["DIGITALOCEAN_ACCESS_TOKEN"]);
    for (const { env } of [checkStep, captureStep]) {
      expect({ ...workflow.env, ...job.env, ...env }).toMatchObject(
        Object.fromEntries(Object.keys(settings).map((name) => [name, expect.any(String)])),
      );
    }
  });

  // Windows tar reads a drive letter as a remote host.
  it.skipIf(process.platform === "win32")("run the workflow's script against an older release", () => {
    const origin = join(root, "origin");
    const bin = join(root, "bin");
    const calls = join(root, "calls");
    const git = (cwd, ...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const save = (message) => {
      git(origin, "add", "--all");
      git(origin, "commit", "--quiet", "--no-gpg-sign", "-m", message);
      return git(origin, "rev-parse", "HEAD");
    };
    mkdirSync(join(origin, "scripts"), { recursive: true });
    git(origin, "init", "--quiet", "--initial-branch=main");
    const log = 'require("node:fs").appendFileSync(process.env.CALLS, words.join(" ") + "\\n");';
    const program = (name, ...body) =>
      writeFileSync(
        join(origin, "scripts", name),
        [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          ...body,
        ].join("\n"),
      );
    program(
      "production-release-marker.mjs",
      'const words = ["marker", process.argv[2], process.env.PRODUCTION_MARKER_PUSH_TOKEN];',
      log,
    );
    program(
      "platform-kubernetes-deployment.mjs",
      "const args = Object.fromEntries(process.argv.slice(3).map((entry) => entry.split(/=(.*)/s)));",
      'if (process.env.FAILING === "node") {',
      '  console.error("Helm revision 7 does not match captured rollback identity of synthetic-detail");',
      "  process.exit(1);",
      "}",
      'const index = require("node:fs").readFileSync(args["--index-manifest"], "utf8");',
      'const words = ["node", "--check-only" in args, String(process.env.PRODUCTION_MARKER_PUSH_TOKEN), index];',
      log,
      'const output = args["--github-output"];',
      'if (output) require("node:fs").appendFileSync(output, "rollback_source_revision=7\\n");',
    );
    const release = save("release");
    git(origin, "branch", "production", release);
    git(origin, "tag", tag, release);
    cpSync(script, join(origin, script));
    const workflowCommit = save("workflow");

    mkdirSync(bin);
    const stub = (name, body) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$CALLS"\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub("doctl", '[ "$2" != get ] || echo chase-sets');
    stub("docker", `if [ "$5" = --raw ]; then echo '{"index":1}'; else echo ${digest}; fi`);

    const run = (target, env = {}) => {
      const runner = mkdtempSync(join(root, "runner-"));
      const workspace = join(runner, "workspace");
      const output = join(runner, "output");
      git(root, "clone", "--quiet", `file://${origin}`, workspace);
      git(workspace, "checkout", "--quiet", "--detach", release);
      writeFileSync(calls, "");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-e", "-c", target.run], {
        cwd: workspace,
        encoding: "utf8",
        env: {
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          CALLS: calls,
          GITHUB_SHA: workflowCommit,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: runner,
          PRODUCTION_MARKER_PUSH_TOKEN: "synthetic-token",
          ...settings,
          ...env,
        },
      });
      const receipt = join(workspace, receiptPath);
      return {
        ...result,
        output: readFileSync(output, "utf8"),
        calls: readFileSync(calls, "utf8").trim().split("\n"),
        receipt: existsSync(receipt) ? JSON.parse(readFileSync(receipt, "utf8")).message : undefined,
      };
    };

    const checked = run(checkStep, { PRODUCTION_MARKER_PUSH_TOKEN: undefined });
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.output).toBe("");
    expect(checked.calls.at(-1)).toBe('node true undefined {"index":1}');

    const captured = run(captureStep);
    expect(captured.status, captured.stderr).toBe(0);
    expect(captured.output).toBe(
      `rollback_source_revision=7\nimage_exists=true\nsmoke_verified=true\nlast_known_good_commit=${release}\nrollback_release_tag=${tag}\n`,
    );
    // Only the reconcile gets the publishing token.
    expect(captured.calls[0]).toBe("marker reconcile synthetic-token");
    expect(captured.calls.at(-1)).toBe('node false undefined {"index":1}');

    for (const target of [checkStep, captureStep]) {
      const refused = run(target, { FAILING: "node" });
      expect(refused.status).toBe(1);
      expect(refused.output).toBe("");
      expect(refused.stderr).toContain("rollback identity mismatch");
      expect(refused.stdout + refused.stderr).not.toContain("synthetic-detail");
      expect(refused.receipt).toBe("rollback identity mismatch");
      expect(run(target, { GITHUB_SHA: "f".repeat(40) }).status).not.toBe(0);
    }
  });
});
