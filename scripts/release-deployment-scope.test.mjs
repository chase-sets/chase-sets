import path from "node:path";
import { describe, expect, it } from "vitest";
import { listChangedFiles, toOutputMap } from "./change-scope.mjs";
import { resolveReleaseDeploymentScope } from "./release-deployment-scope.mjs";

const productionCommit = "a".repeat(40);
const deployableCommit = "b".repeat(40);
const docsCommit = "c".repeat(40);
const previewCleanupSweep = "scripts/digitalocean-preview-cleanup-sweep.mjs";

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
  parentRef = deployableCommit,
  changedFiles,
  diffFails = false,
}) {
  const baseDir = path.join(process.cwd(), "repo");
  const appended = [];
  const listedDiffs = [];
  const writes = [];
  const showProductionRef = productionRef === null ? failure() : "";
  const base = productionRef ?? parentRef;
  const exec = execRecorder({
    "fetch origin production": "",
    "show-ref --verify --quiet refs/remotes/origin/production": showProductionRef,
    "rev-parse origin/production": productionRef ? `${productionRef}\n` : "",
    [`rev-parse ${docsCommit}^`]: parentRef ? `${parentRef}\n` : failure(),
    [`merge-base ${base} ${docsCommit}`]: `${base}\n`,
    [`diff --no-renames --name-only ${base}...${docsCommit}`]: diffFails ? failure() : changedFiles.join("\n"),
  });

  const result = resolveReleaseDeploymentScope(
    {
      eventName,
      releaseCommit: docsCommit,
      forceDeploy,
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
    const { result, appended, listedDiffs, writes } = resolveWithGit({
      eventName: "workflow_dispatch",
      productionRef: productionCommit,
      changedFiles,
    });
    const changedFilesJson = JSON.stringify(changedFiles);

    expect(result.deploy).toBe(false);
    expect(listedDiffs).toEqual([{ base: productionCommit, head: docsCommit }]);
    expect(result.scope.changedFiles).toEqual(changedFiles);
    expect(result.output).toEqual({ ...toOutputMap(result.scope), deploy: "false" });
    expect(result.output).toMatchObject({ terraform: "true", cluster_preview: "true" });
    expect(appended[0].value).toContain("\ndeploy=false\n");
    expect(appended[0].value).toContain(`changed_files_json=${changedFilesJson}\n`);
    expect(writes).toEqual([{ outputPath: "changed-files.json", value: `${changedFilesJson}\n` }]);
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
      "fetch origin production": "",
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
      "fetch origin production": "",
      "show-ref --verify --quiet refs/remotes/origin/production": "",
      "rev-parse origin/production": `${productionCommit}\n`,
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

  it("writes an empty changed-files file when a manual force deploy skips diff scoping", () => {
    const writes = [];
    const exec = execRecorder({ "fetch origin production": "" });

    resolveReleaseDeploymentScope(
      {
        eventName: "workflow_dispatch",
        releaseCommit: docsCommit,
        forceDeploy: true,
        githubOutputPath: "github-output.txt",
        changedFilesOutPath: "changed-files.json",
        gitPath: "git",
      },
      {
        cwd: path.join(process.cwd(), "repo"),
        execFileSync: exec.execFileSync,
        appendFileSync: () => {},
        writeFileSync: (outputPath, value) => writes.push({ outputPath, value }),
        log: () => {},
      },
    );

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0].value)).toEqual([]);
  });

  it("keeps manual force_deploy as an explicit deployment override", () => {
    const { result, appended, listedDiffs } = resolveWithGit({
      eventName: "workflow_dispatch",
      forceDeploy: true,
      productionRef: deployableCommit,
      changedFiles: [previewCleanupSweep],
    });

    expect(result.reason).toBe("manual-force");
    expect(result.deploy).toBe(true);
    expect(listedDiffs).toEqual([]);
    expect(appended[0].value).toContain("deploy=true");
    expect(appended[0].value).toContain("changed_files_json=[]");
  });
});
