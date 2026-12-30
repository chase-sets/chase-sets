import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseVerifyStaticChain } from "./lib/verify-static-chain.mjs";
import { AUTHORITY_ROOT, readSecretGrants, stepAnchors } from "./managed-postgres-authority-sources.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const workflowPath = ".github/workflows/platform-production.yml";
const grantPath = `${AUTHORITY_ROOT}/platform-production/deploy.json`;
const validGrants = { "name:Deploy": { A_SECRET: "application-runtime" } };
const roots = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function write(root, path, contents) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof contents === "string" ? contents : `${JSON.stringify(contents, null, 2)}\n`);
}

async function track(root) {
  await execFileAsync("git", ["-c", "core.ignorecase=false", "add", "-A", "--", AUTHORITY_ROOT], { cwd: root });
}

async function fixture(grants = validGrants) {
  const root = await mkdtemp(join(tmpdir(), "managed-postgres-authority-sources-"));
  roots.push(root);
  await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: root });
  await write(root, workflowPath, { jobs: { deploy: { steps: [] } } });
  await write(root, grantPath, grants);
  await track(root);
  return root;
}

describe("workflow secret grants", () => {
  it("reads every committed grant and grants no operator session keyring", async () => {
    const { grants, errors } = await readSecretGrants(repositoryRoot);
    expect(errors).toEqual([]);
    expect(grants.length).toBeGreaterThan(0);
    expect(grants.map(({ secretName }) => secretName)).not.toContain("CATALOG_OPERATOR_SESSION_KEYRING_JSON");
  });

  it("grants release-marker-publication only to the production marker App key at its mint steps", async () => {
    const { grants } = await readSecretGrants(repositoryRoot);
    const mint = "uses:actions/create-github-app-token";
    expect(
      grants
        .filter(
          ({ secretName, purpose }) =>
            secretName === "PRODUCTION_MARKER_APP_PRIVATE_KEY" || purpose === "release-marker-publication",
        )
        .map((grant) => ({ ...grant, stepAnchor: grant.stepAnchor.replace(/@[0-9a-f]{40}/, "") })),
    ).toEqual(
      [
        ["deploy-production", mint],
        ["deploy-production", `${mint}#2`],
        ["reconcile-production-marker", mint],
      ].map(([jobId, stepAnchor]) => ({
        file: workflowPath,
        jobId,
        stepAnchor,
        secretName: "PRODUCTION_MARKER_APP_PRIVATE_KEY",
        purpose: "release-marker-publication",
      })),
    );
  });

  it("runs the guard on every change", async () => {
    const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
    expect(parseVerifyStaticChain(pkg).map(({ name }) => name)).toContain("check:managed-postgres-authority");
    expect(pkg.scripts["check:managed-postgres-authority"]).toBe("node ./scripts/managed-postgres-authority-guard.mjs");
  });

  it("reads tracked JSON files only", async () => {
    const root = await fixture();
    await write(root, `${AUTHORITY_ROOT}/README.md`, "Not a grant.\n");
    await track(root);
    await write(root, `${AUTHORITY_ROOT}/untracked/job.json`, "{invalid");
    expect(await readSecretGrants(root)).toEqual({
      grants: [
        {
          file: workflowPath,
          jobId: "deploy",
          stepAnchor: "name:Deploy",
          secretName: "A_SECRET",
          purpose: "application-runtime",
        },
      ],
      errors: [],
    });
    await rm(join(root, AUTHORITY_ROOT), { recursive: true });
    expect(await readSecretGrants(root)).toEqual({ grants: [], errors: [] });
  });

  it("refuses to run without a tracked file list", async () => {
    const root = await fixture();
    await rm(join(root, ".git"), { recursive: true, force: true });
    await writeFile(join(root, ".git"), "gitdir: ./absent\n");
    expect(await readSecretGrants(root)).toEqual({
      grants: [],
      errors: [{ file: AUTHORITY_ROOT, reason: "tracked files cannot be listed" }],
    });
  });

  it.each([
    ["null", null, "must name at least one step, and at least one secret under each step"],
    ["an array", [], "must name at least one step, and at least one secret under each step"],
    ["no steps", {}, "must name at least one step, and at least one secret under each step"],
    [
      "a step without secrets",
      { "step:1": {} },
      "must name at least one step, and at least one secret under each step",
    ],
    [
      "the list form this replaced",
      { grants: [{ secretName: "A_SECRET", purpose: "alerting" }] },
      "must name at least one step, and at least one secret under each step",
    ],
    ["an invalid secret name", { "step:1": { "bad-name": "alerting" } }, "has an invalid secret name"],
    ["an unknown purpose", { "step:1": { A_SECRET: "unreviewed" } }, "has an unknown purpose"],
    ["a purpose that is not text", { "step:1": { A_SECRET: ["alerting"] } }, "has an unknown purpose"],
    ["invalid JSON", "{broken", "is not valid JSON"],
    [
      "a repeated step",
      '{\n  "step:1": {\n    "A_SECRET": "alerting"\n  },\n  "step:1": {\n    "B_SECRET": "alerting"\n  }\n}\n',
      "repeats a name or is not formatted",
    ],
    [
      "a repeated secret",
      '{\n  "step:1": {\n    "A_SECRET": "alerting",\n    "A_SECRET": "test-credentials"\n  }\n}\n',
      "repeats a name or is not formatted",
    ],
  ])("refuses a grant file with %s", async (_label, contents, reason) => {
    const root = await fixture(contents);
    expect(await readSecretGrants(root)).toEqual({ grants: [], errors: [{ file: grantPath, reason }] });
  });

  it.each([
    [
      "a missing job",
      async (root) => rename(join(root, grantPath), join(root, `${AUTHORITY_ROOT}/platform-production/absent.json`)),
      { file: `${AUTHORITY_ROOT}/platform-production/absent.json`, reason: "the workflow has no such job" },
    ],
    [
      "a missing workflow",
      async (root) => rm(join(root, workflowPath)),
      { file: grantPath, reason: "no such workflow" },
    ],
    [
      "a workflow name in another case",
      async (root) => {
        const from = join(root, `${AUTHORITY_ROOT}/platform-production`);
        await rename(from, `${from}-renamed`);
        await rename(`${from}-renamed`, join(root, `${AUTHORITY_ROOT}/Platform-Production`));
      },
      { file: `${AUTHORITY_ROOT}/Platform-Production/deploy.json`, reason: "workflow name differs in case" },
    ],
    [
      "a nested path",
      async (root) => write(root, `${AUTHORITY_ROOT}/nested/platform-production/deploy.json`, validGrants),
      {
        file: `${AUTHORITY_ROOT}/nested/platform-production/deploy.json`,
        reason: "must be named <workflow>/<job>.json",
      },
    ],
    [
      "two workflows of one name",
      async (root) => copyFile(join(root, workflowPath), join(root, ".github/workflows/platform-production.yaml")),
      { file: workflowPath, reason: "shares its name with .github/workflows/platform-production.yaml" },
    ],
    [
      "two workflows of one name in different folders and case",
      async (root) => write(root, ".github/workflows/nested/Platform-Production.yml", { jobs: { deploy: {} } }),
      { file: workflowPath, reason: "shares its name with .github/workflows/nested/Platform-Production.yml" },
    ],
    [
      "a workflow that is not valid YAML",
      async (root) => write(root, workflowPath, "jobs: [unterminated"),
      { file: workflowPath, reason: "workflow cannot be parsed" },
    ],
  ])("refuses %s", async (_label, change, error) => {
    const root = await fixture();
    await change(root);
    await track(root);
    expect((await readSecretGrants(root)).errors).toContainEqual(error);
  });
});

describe("step anchors", () => {
  const steps = [
    { name: " Read ", run: "true" },
    { name: "Checkout", uses: "actions/checkout@v1" },
    { run: "true" },
    { name: "Read", run: "true" },
    { name: "Read#2", run: "true" },
    { uses: "actions/checkout@v1" },
    { name: "Read", run: "true" },
  ];
  const anchors = [
    "name:Read",
    "uses:actions/checkout@v1",
    "step:3",
    "name:Read#2",
    "name:Read#2#2",
    "uses:actions/checkout@v1#2",
    "name:Read#3",
  ];

  it("names each step once, by its action, its name or its position", () => {
    expect(stepAnchors(steps)).toEqual(anchors);
  });

  it("keeps the anchors of named steps when another step is added before them", () => {
    const [, ...after] = stepAnchors([{ name: "Added", run: "true" }, ...steps]);
    expect(after).toEqual(anchors.with(2, "step:4"));
  });
});
