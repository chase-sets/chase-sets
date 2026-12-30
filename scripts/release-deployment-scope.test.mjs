import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listChangedFiles, toOutputMap } from "./change-scope.mjs";
import { classifyProductionRecoveryMode } from "./production-recovery-mode.mjs";
import { parseReleaseDeploymentScopeArgs, resolveReleaseDeploymentScope } from "./release-deployment-scope.mjs";

const productionCommit = "a".repeat(40);
const deployableCommit = "b".repeat(40);
const docsCommit = "c".repeat(40);
const previewCleanupSweep = "scripts/digitalocean-preview-cleanup-sweep.mjs";
const bootstrapDbEnrollmentCheck = "deployables/platform-api/scripts/check-bootstrap-db-enrollment.mjs";

function workspace(baseDir, root, dirName, name, dependencies = {}) {
  return {
    name,
    dir: path.join(baseDir, root, dirName),
    dirName,
    root,
    packageJson: {
      name,
      dependencies,
      scripts: { test: "vitest run" },
    },
  };
}

function execRecorder(responses = {}) {
  const calls = [];
  return {
    calls,
    execFileSync: (_command, args) => {
      calls.push(args);
      const key = args.join(" ");
      const response = responses[key];
      if (response instanceof Error) {
        throw response;
      }
      return response ?? "";
    },
  };
}

function failure() {
  const error = new Error("git command failed");
  error.status = 1;
  return error;
}

function resolveWithGit({
  eventName = "push",
  forceDeploy = false,
  productionRef,
  fetchFails = false,
  parentRef = deployableCommit,
  mergeBase = productionRef ?? parentRef,
  changedFiles,
  diffFails = false,
  losslessDiff = Buffer.from(changedFiles.map((file) => `${file}\0`).join("")),
  productionBound,
  ancestry = "",
}) {
  const baseDir = path.join(process.cwd(), "repo");
  const appended = [];
  const listedDiffs = [];
  const writes = [];
  const showProductionRef = productionRef === null ? failure() : "";
  const base = productionRef ?? parentRef;
  const exec = execRecorder({
    "fetch origin refs/heads/production": fetchFails ? failure() : "",
    "rev-parse --verify FETCH_HEAD^{commit}": productionRef ? `${productionRef}\n` : failure(),
    "show-ref --verify --quiet refs/remotes/origin/production": showProductionRef,
    "rev-parse refs/remotes/origin/production": productionRef ? `${productionRef}\n` : "",
    [`rev-parse ${docsCommit}^`]: parentRef ? `${parentRef}\n` : failure(),
    [`merge-base ${base} ${docsCommit}`]: `${mergeBase}\n`,
    [`merge-base --is-ancestor ${base} ${docsCommit}`]: ancestry,
    [`diff --no-renames --name-only ${mergeBase}...${docsCommit}`]: diffFails ? failure() : changedFiles.join("\n"),
    [`diff --no-renames --name-only -z ${mergeBase}...${docsCommit}`]: losslessDiff,
  });

  const result = resolveReleaseDeploymentScope(
    {
      eventName,
      releaseCommit: docsCommit,
      forceDeploy,
      productionBound,
      githubOutputPath: "github-output.txt",
      changedFilesOutPath: "changed-files.json",
      gitPath: "git",
    },
    {
      cwd: baseDir,
      execFileSync: exec.execFileSync,
      appendFileSync: (outputPath, value) => appended.push({ outputPath, value }),
      writeFileSync: (outputPath, value) => writes.push({ outputPath, value }),
      listChangedFiles: (base, head, options) => {
        listedDiffs.push({ base, head });
        return listChangedFiles(base, head, options);
      },
      log: () => {},
      workspaces: [workspace(baseDir, "deployables", "platform-api", "@test/platform-api")],
    },
  );

  return { result, appended, listedDiffs, writes, gitCalls: exec.calls };
}

describe("release deployment scope", () => {
  it("takes the no-deploy path when the real release diff is empty", () => {
    const sha = "1".repeat(40);
    const execFileSync = (_command, args) => {
      if (args[0] === "show-ref") return "refs/remotes/origin/production\n";
      if (args[0] === "rev-parse" || args[0] === "merge-base") return `${sha}\n`;
      if (args[0] === "diff") return "";
      throw new Error(`unexpected git command: ${args.join(" ")}`);
    };

    const result = resolveReleaseDeploymentScope(
      { eventName: "push", releaseCommit: sha, forceDeploy: false },
      {
        cwd: path.join(process.cwd(), "repo"),
        execFileSync,
        appendFileSync: () => {},
        listChangedFiles,
        workspaces: [],
        log: () => {},
      },
    );

    expect(result).toMatchObject({ deploy: false, reason: "scoped" });
    expect(result.scope.changedFiles).toEqual([]);
  });

  it.each([
    ["failed fetch with a cached production marker", deployableCommit, true],
    ["failed fetch with only the docs commit's parent", null, true],
    ["unresolved fetched marker", null, false],
  ])("refuses an unverified workflow dispatch base: %s", (_, productionRef, fetchFails) => {
    expect(() =>
      resolveWithGit({ eventName: "workflow_dispatch", productionRef, fetchFails, changedFiles: ["docs/index.md"] }),
    ).toThrow("git command failed");
  });

  it("uses the freshly fetched production branch for a cumulative automatic dispatch", () => {
    const { result, gitCalls, listedDiffs } = resolveWithGit({
      eventName: "workflow_dispatch",
      productionRef: productionCommit,
      changedFiles: ["deployables/platform-api/src/main.ts", "docs/index.md"],
    });
    expect(gitCalls.slice(0, 2)).toEqual([
      ["fetch", "origin", "refs/heads/production"],
      ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
    ]);
    expect(listedDiffs).toEqual([{ base: productionCommit, head: docsCommit }]);
    expect(result.deploy).toBe(true);
  });

  it("deploys a latest docs-only push when production has pending deployable commits", () => {
    const { result, appended, listedDiffs } = resolveWithGit({
      productionRef: productionCommit,
      changedFiles: ["deployables/platform-api/src/main.ts", "docs/index.md"],
    });

    expect(result.reason).toBe("scoped");
    expect(result.baseCommit).toBe(productionCommit);
    expect(result.deploy).toBe(true);
    expect(listedDiffs).toEqual([{ base: productionCommit, head: docsCommit }]);
    expect(appended[0].value).toContain("deploy=true");
    expect(appended[0].value).toContain('changed_files_json=["deployables/platform-api/src/main.ts","docs/index.md"]');
  });

  it("accepts a docs-only no-op only after the deployed marker already includes the deployable commit", () => {
    const { result, appended, listedDiffs } = resolveWithGit({
      productionRef: deployableCommit,
      changedFiles: ["docs/index.md"],
    });

    expect(result.reason).toBe("scoped");
    expect(result.baseCommit).toBe(deployableCommit);
    expect(result.deploy).toBe(false);
    expect(listedDiffs).toEqual([{ base: deployableCommit, head: docsCommit }]);
    expect(appended[0].value).toContain("deploy=false");
    expect(appended[0].value).toContain('changed_files_json=["docs/index.md"]');
  });

  it("excludes only the preview cleanup sweep from the deploy decision and keeps the full policy output", () => {
    const changedFiles = [
      "scripts/ci-gate-plan.mjs",
      "scripts/ci-gate-plan.test.mjs",
      previewCleanupSweep,
      "scripts/digitalocean-preview-cleanup-sweep.test.mjs",
    ];
    const { result, appended, listedDiffs, writes, gitCalls } = resolveWithGit({
      eventName: "workflow_dispatch",
      productionRef: productionCommit,
      mergeBase: deployableCommit,
      changedFiles,
    });
    const changedFilesJson = JSON.stringify(changedFiles);

    expect(result.deploy).toBe(false);
    expect(listedDiffs).toEqual([{ base: productionCommit, head: docsCommit }]);
    expect(gitCalls).toContainEqual([
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      `${deployableCommit}...${docsCommit}`,
    ]);
    expect(result.scope.changedFiles).toEqual(changedFiles);
    expect(result.output).toEqual({ ...toOutputMap(result.scope), deploy: "false" });
    expect(result.output).toMatchObject({ terraform: "true", cluster_preview: "true" });
    expect(appended[0].value).toContain("\ndeploy=false\n");
    expect(appended[0].value).toContain(`changed_files_json=${changedFilesJson}\n`);
    expect(appended[0].value).toContain(`\nrelease_base_commit=${productionCommit}\n`);
    expect(writes).toEqual([{ outputPath: "changed-files.json", value: `${changedFilesJson}\n` }]);
  });

  it.each([[bootstrapDbEnrollmentCheck], [bootstrapDbEnrollmentCheck, previewCleanupSweep]].map((files) => [files]))(
    "skips rollout for corroborated non-release paths %j",
    (changedFiles) => {
      const { result, writes } = resolveWithGit({ productionRef: productionCommit, changedFiles });
      expect(result.deploy).toBe(false);
      expect(result.scope).toMatchObject({ deployRequired: true, changedFiles });
      expect(result.output).toEqual({ ...toOutputMap(result.scope), deploy: "false" });
      expect(writes).toEqual([{ outputPath: "changed-files.json", value: `${JSON.stringify(changedFiles)}\n` }]);
    },
  );

  it("still deploys when the enrollment checker changes with actual Platform API runtime code", () => {
    const changedFiles = [bootstrapDbEnrollmentCheck, "deployables/platform-api/src/main.ts"];
    const { result } = resolveWithGit({ productionRef: productionCommit, changedFiles });
    expect(result.deploy).toBe(true);
    expect(result.scope.changedFiles).toEqual(changedFiles);
  });

  it("still deploys when the apparent enrollment-only diff cannot be corroborated", () => {
    const changedFiles = [bootstrapDbEnrollmentCheck];
    const { result } = resolveWithGit({
      productionRef: productionCommit,
      changedFiles,
      losslessDiff: Buffer.from(` ${bootstrapDbEnrollmentCheck}\0`),
    });
    expect(result.deploy).toBe(true);
    expect(result.output).toEqual(toOutputMap(result.scope));
  });

  it("still deploys for a real Git path with leading whitespace before the sweep path", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "release-deployment-scope-"));
    const git = (args) =>
      execFileSync(
        "git",
        [
          "-c",
          "core.autocrlf=false",
          "-c",
          "core.hooksPath=.git/hooks",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        { cwd, encoding: "utf8" },
      );
    try {
      git(["init", "--quiet", "--template="]);
      git(["commit", "--quiet", "--allow-empty", "-m", "synthetic base"]);
      const actualPath = ` ${previewCleanupSweep}`;
      mkdirSync(path.join(cwd, path.dirname(actualPath)));
      writeFileSync(path.join(cwd, actualPath), "inert fixture\n");
      git(["add", "--", actualPath]);
      git(["commit", "--quiet", "-m", "synthetic path change"]);
      const head = git(["rev-parse", "HEAD"]).trim();
      expect(git(["diff", "--no-renames", "--name-only", "-z", `${head}^...${head}`])).toBe(`${actualPath}\0`);

      const result = resolveReleaseDeploymentScope(
        { eventName: "push", releaseCommit: head },
        {
          cwd,
          execFileSync: (command, args, options) => (args[0] === "fetch" ? "" : execFileSync(command, args, options)),
          log: () => {},
          workspaces: [],
        },
      );

      expect(result.scope.changedFiles).toEqual([previewCleanupSweep]);
      expect(result.deploy).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ["failed read", failure()],
    ["empty read", Buffer.alloc(0)],
    ["non-binary output", `docs/index.md\0${previewCleanupSweep}\0`],
    ["missing terminator", Buffer.from(`docs/index.md\0${previewCleanupSweep}`)],
    ["empty path entry", Buffer.from(`docs/index.md\0\0${previewCleanupSweep}\0`)],
    ["extra path", Buffer.from(`docs/index.md\0${previewCleanupSweep}\0zz-unlisted.mjs\0`)],
    ["mismatched companion path", Buffer.from(`docs/index.md \0${previewCleanupSweep}\0`)],
  ])("keeps the original deploy decision on lossless diff %s", (_name, losslessDiff) => {
    const changedFiles = ["docs/index.md", previewCleanupSweep];
    const { result } = resolveWithGit({ productionRef: productionCommit, changedFiles, losslessDiff });

    expect(result.deploy).toBe(true);
    expect(result.scope.changedFiles).toEqual(changedFiles);
    expect(result.output).toEqual(toOutputMap(result.scope));
  });

  it.each([
    "deployables/platform-api/src/main.ts",
    "infrastructure/helm/platform/Chart.yaml",
    "infrastructure/digitalocean/platform/main.tf",
    "scripts/digitalocean-drift-digest.mjs",
    "scripts/digitalocean-preview-cleanup-sweep-support.mjs",
  ])("still deploys when the preview cleanup sweep changes alongside %s", (file) => {
    const { result } = resolveWithGit({ productionRef: productionCommit, changedFiles: [previewCleanupSweep, file] });

    expect(result.deploy).toBe(true);
    expect(result.output.deploy).toBe("true");
    expect(JSON.parse(result.output.changed_files_json)).toEqual([previewCleanupSweep, file].sort());
  });

  it("retains a deployable rename source when git reports it alongside the cleanup path", () => {
    const renameSource = "scripts/digitalocean-terraform-state-snapshot.mjs";
    const { result, gitCalls } = resolveWithGit({
      productionRef: productionCommit,
      changedFiles: [previewCleanupSweep, renameSource],
    });

    expect(gitCalls).toContainEqual(["diff", "--no-renames", "--name-only", `${productionCommit}...${docsCommit}`]);
    expect(result.deploy).toBe(true);
    expect(JSON.parse(result.output.changed_files_json)).toEqual([previewCleanupSweep, renameSource]);
  });

  it("requires deployment when neither a production marker nor a parent is available", () => {
    const { result, listedDiffs } = resolveWithGit({
      productionRef: null,
      parentRef: null,
      changedFiles: [previewCleanupSweep],
    });

    expect(result).toMatchObject({ deploy: true, reason: "missing-base", baseCommit: null });
    expect(listedDiffs).toEqual([]);
  });

  it("does not turn a failed release diff into a no-deploy decision", () => {
    expect(() => resolveWithGit({ productionRef: productionCommit, changedFiles: [], diffFails: true })).toThrow(
      "diff-failed",
    );
  });

  it("scopes a queued push even when newer main exists so the pending deploy can apply", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const appended = [];
    const listedDiffs = [];
    const exec = execRecorder({
      "fetch origin refs/heads/production": "",
      "show-ref --verify --quiet refs/remotes/origin/production": failure(),
      [`rev-parse ${deployableCommit}^`]: `${productionCommit}\n`,
    });

    const result = resolveReleaseDeploymentScope(
      {
        eventName: "push",
        releaseCommit: deployableCommit,
        forceDeploy: false,
        githubOutputPath: "github-output.txt",
        gitPath: "git",
      },
      {
        cwd: baseDir,
        execFileSync: exec.execFileSync,
        appendFileSync: (outputPath, value) => appended.push({ outputPath, value }),
        listChangedFiles: (base, head) => {
          listedDiffs.push({ base, head });
          return ["deployables/platform-api/src/main.ts"];
        },
        workspaces: [workspace(baseDir, "deployables", "platform-api", "@test/platform-api")],
        log: () => {},
      },
    );

    expect(result.reason).toBe("scoped");
    expect(result.deploy).toBe(true);
    expect(listedDiffs).toEqual([{ base: productionCommit, head: deployableCommit }]);
    expect(appended[0].value).toContain("deploy=true");
    expect(exec.calls).not.toContainEqual(["fetch", "origin", "main"]);
  });

  it("writes the changed-files list to a file so downstream steps avoid the CLI argument limit", () => {
    const baseDir = path.join(process.cwd(), "repo");
    const writes = [];
    const exec = execRecorder({
      "fetch origin refs/heads/production": "",
      "show-ref --verify --quiet refs/remotes/origin/production": "",
      "rev-parse refs/remotes/origin/production": `${productionCommit}\n`,
    });

    const result = resolveReleaseDeploymentScope(
      {
        eventName: "push",
        releaseCommit: docsCommit,
        forceDeploy: false,
        githubOutputPath: "github-output.txt",
        changedFilesOutPath: "changed-files.json",
        gitPath: "git",
      },
      {
        cwd: baseDir,
        execFileSync: exec.execFileSync,
        appendFileSync: () => {},
        writeFileSync: (outputPath, value) => writes.push({ outputPath, value }),
        listChangedFiles: () => ["deployables/platform-api/src/main.ts", "docs/index.md"],
        workspaces: [workspace(baseDir, "deployables", "platform-api", "@test/platform-api")],
        log: () => {},
      },
    );

    expect(result.deploy).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0].outputPath).toBe("changed-files.json");
    expect(JSON.parse(writes[0].value)).toEqual(["deployables/platform-api/src/main.ts", "docs/index.md"]);
  });

  describe("manual force_deploy", () => {
    const forced = (overrides) =>
      resolveWithGit({
        eventName: "workflow_dispatch",
        forceDeploy: true,
        productionRef: productionCommit,
        ...overrides,
      });

    it("forces the deploy decision and still reports what the release really changes", () => {
      const changedFiles = ["bounded-contexts/payments/src/migrations/0042-refund-totals.sql", "docs/index.md"];
      const { result, appended, listedDiffs, writes, gitCalls } = forced({ changedFiles });

      expect(result).toMatchObject({ deploy: true, reason: "manual-force", baseCommit: productionCommit });
      expect(gitCalls.slice(0, 3)).toEqual([
        ["fetch", "origin", "refs/heads/production"],
        ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
        ["merge-base", "--is-ancestor", productionCommit, docsCommit],
      ]);
      expect(listedDiffs).toEqual([{ base: productionCommit, head: docsCommit }]);
      expect(result.output).toEqual({ ...toOutputMap(result.scope), deploy: "true" });
      expect(appended[0].value).toContain("deploy=true");
      expect(writes).toEqual([{ outputPath: "changed-files.json", value: `${JSON.stringify(changedFiles)}\n` }]);
      // The restore-point decision reads exactly this file, so a forced migration release no longer looks routine.
      expect(
        classifyProductionRecoveryMode({
          releaseCommit: docsCommit,
          changedFilesJson: writes[0].value,
          forceRestorePoint: false,
          recoveryReason: "",
          checkedAt: "2030-01-01T00:00:00Z",
        }).record,
      ).toMatchObject({ mode: "precreated-fork", restorePointRequired: true });
    });

    it("deploys a change that scoping alone would skip", () => {
      const { result } = forced({ changedFiles: ["docs/index.md"] });
      expect(result.scope.deployRequired).toBe(false);
      expect(result).toMatchObject({ deploy: true, reason: "manual-force" });
      expect(result.output.deploy).toBe("true");
    });

    it("redeploys the marker commit itself, the emergency use that changes nothing", () => {
      const { result, writes } = forced({ productionRef: docsCommit, changedFiles: [] });
      expect(result).toMatchObject({ deploy: true, reason: "manual-force", baseCommit: docsCommit });
      expect(JSON.parse(writes[0].value)).toEqual([]);
    });

    it("refuses a release that does not contain the production marker before writing any output", () => {
      const effects = [];
      const exec = execRecorder({
        "rev-parse --verify FETCH_HEAD^{commit}": `${productionCommit}\n`,
        [`merge-base --is-ancestor ${productionCommit} ${docsCommit}`]: failure(),
      });
      expect(() =>
        resolveReleaseDeploymentScope(
          {
            eventName: "workflow_dispatch",
            releaseCommit: docsCommit,
            forceDeploy: true,
            githubOutputPath: "github-output.txt",
            changedFilesOutPath: "changed-files.json",
          },
          {
            cwd: path.join(process.cwd(), "repo"),
            execFileSync: exec.execFileSync,
            appendFileSync: () => effects.push("output"),
            writeFileSync: () => effects.push("changed-files"),
            listChangedFiles: () => effects.push("diff"),
            log: () => {},
            workspaces: [],
          },
        ),
      ).toThrow(`Forced release ${docsCommit} does not contain the production marker ${productionCommit}.`);
      expect(effects).toEqual([]);
      expect(exec.calls.at(-1)).toEqual(["merge-base", "--is-ancestor", productionCommit, docsCommit]);
    });

    it("refuses when git cannot answer the ancestry question", () => {
      const unreadable = Object.assign(new Error("fatal: bad object"), { status: 128 });
      for (const ancestry of [unreadable, new Error("spawn git ENOENT")]) {
        expect(() => forced({ ancestry, changedFiles: ["docs/index.md"] })).toThrow(
          "Cannot verify that the forced release contains the production marker.",
        );
      }
    });

    it.each([
      ["failed marker fetch", productionCommit, true],
      ["unresolved fetched marker", null, false],
    ])("refuses a %s instead of deploying unscoped", (_name, productionRef, fetchFails) => {
      expect(() => forced({ productionRef, fetchFails, changedFiles: ["docs/index.md"] })).toThrow(
        "git command failed",
      );
    });

    it("does not turn a failed release diff into an unscoped forced deploy", () => {
      expect(() => forced({ changedFiles: [], diffFails: true })).toThrow("diff-failed");
    });

    it.each([
      ["an older release", failure(), false],
      ["an unreadable marker", "", true],
    ])("keeps a staging-only recovery of %s unscoped and outside the marker rule", (_name, ancestry, fetchFails) => {
      const { result, appended, listedDiffs, writes, gitCalls } = forced({
        productionBound: false,
        ancestry,
        fetchFails,
        changedFiles: [previewCleanupSweep],
      });

      expect(result).toMatchObject({ deploy: true, reason: "manual-force", baseCommit: null });
      expect(listedDiffs).toEqual([]);
      expect(gitCalls).toEqual([["fetch", "origin", "refs/heads/production"]]);
      expect(appended[0].value).toContain("deploy=true");
      expect(appended[0].value).toContain("changed_files_json=[]");
      expect(writes).toEqual([{ outputPath: "changed-files.json", value: "[]\n" }]);
    });

    it("reads the production-bound flag strictly and defaults it on", () => {
      const parse = (argv, env = {}) => parseReleaseDeploymentScopeArgs(argv, env);
      expect(parse([]).productionBound).toBe(true);
      expect(parse(["--production-bound", "false"]).productionBound).toBe(false);
      expect(parse([], { PRODUCTION_BOUND: "false" }).productionBound).toBe(false);
      // A missing or empty value keeps the marker rule on.
      expect(parse(["--production-bound", ""]).productionBound).toBe(true);
      expect(() => parse(["--production-bound", "maybe"])).toThrow("PRODUCTION_BOUND must be true or false.");
      expect(() => parse(["--force-deploy", "yes"])).toThrow("FORCE_DEPLOY must be true or false.");
    });
  });
});
