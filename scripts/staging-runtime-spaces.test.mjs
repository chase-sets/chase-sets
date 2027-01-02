import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classifyCredentialHealth, runLivenessRow } from "./credential-health.mjs";
import { loadCredentialInventory } from "./credential-inventory.mjs";
import { resolveStagingSpaces, stagingSpacesBundle, stagingSpacesLegacy } from "./staging-runtime-spaces.mjs";

const accessKeyId = "synthetic-staging-access";
const secretAccessKey = "synthetic-staging-secret+/=";
const legacy = Object.fromEntries(stagingSpacesLegacy.map((name, index) => [name, `synthetic-legacy-${index}`]));
const bundled = { ...legacy, [stagingSpacesBundle]: JSON.stringify({ accessKeyId, secretAccessKey }) };
const sentinels = [
  accessKeyId,
  secretAccessKey,
  ...Object.values(legacy),
  Buffer.from(secretAccessKey).toString("base64"),
  encodeURIComponent(secretAccessKey),
];
const cli = fileURLToPath(new URL("./staging-runtime-spaces.mjs", import.meta.url));
function execute(mode, env, source, entry = cli) {
  const args = source === undefined ? [] : [process.execPath, "-e", source];
  return spawnSync(process.execPath, [entry, mode, ...args], {
    env: { ...process.env, GITHUB_ACTIONS: "", ...env },
    encoding: "utf8",
  });
}

function expectNoCredentials(text) {
  for (const value of sentinels) expect(text).not.toContain(value);
}

describe("staging runtime storage credential selection", () => {
  it("reads both values from one bundle and uses the complete legacy pair only when it is unset", () => {
    expect(resolveStagingSpaces(bundled)).toEqual({ accessKeyId, secretAccessKey });
    for (const env of [legacy, { ...legacy, [stagingSpacesBundle]: "" }]) {
      expect(resolveStagingSpaces(env)).toEqual({
        accessKeyId: "synthetic-legacy-0",
        secretAccessKey: "synthetic-legacy-1",
      });
    }
  });

  it.each([
    [`{${accessKeyId}`, stagingSpacesBundle],
    ["null", stagingSpacesBundle],
    ["[]", stagingSpacesBundle],
    [" ", stagingSpacesBundle],
    [JSON.stringify({ accessKeyId }), `${stagingSpacesBundle}.secretAccessKey`],
    [JSON.stringify({ secretAccessKey }), `${stagingSpacesBundle}.accessKeyId`],
    [JSON.stringify({ accessKeyId, secretAccessKey: "hidden\nvalue" }), `${stagingSpacesBundle}.secretAccessKey`],
    [JSON.stringify({ accessKeyId: `${accessKeyId}\r\n`, secretAccessKey }), `${stagingSpacesBundle}.accessKeyId`],
    [JSON.stringify({ accessKeyId, secretAccessKey, unknown: accessKeyId }), "unexpected fields"],
  ])("rejects an invalid supplied bundle before starting a child", (bundle, field) => {
    const env = { ...legacy, [stagingSpacesBundle]: bundle, GITHUB_ACTIONS: "true" };
    for (const mode of ["validate", "apply", "run"]) {
      const result = execute(mode, env, mode === "validate" ? undefined : 'console.log("child-started")');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(field);
      expect(result.stdout).toBe("");
      expectNoCredentials(result.stderr);
    }
  });

  it("names a missing legacy field without printing its partner", () => {
    const result = execute("validate", { ...legacy, [stagingSpacesBundle]: "", [stagingSpacesLegacy[1]]: "" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(stagingSpacesLegacy[1]);
    expectNoCredentials(result.stderr);
  });

  it.each(["a key", "a\u00e9key"])("rejects invalid legacy credential characters", (value) => {
    expect(() => resolveStagingSpaces({ ...legacy, [stagingSpacesLegacy[0]]: value })).toThrow(stagingSpacesLegacy[0]);
  });
});

const childCheck = `
const env = process.env;
const names = ["CATALOG_ASSET_S3", "MARKETPLACE_LISTING_PHOTO_S3"];
if (!names.every(name => env[name + "_ACCESS_KEY_ID"] === ${JSON.stringify(accessKeyId)}
  && env[name + "_SECRET_ACCESS_KEY"] === ${JSON.stringify(secretAccessKey)})) process.exit(3);
if (${JSON.stringify([stagingSpacesBundle, ...stagingSpacesLegacy])}.some(name => name in env)) process.exit(4);
`;

it("registers the selected pair and its diagnostic forms with the runner, not a local console", () => {
  const result = execute("validate", { ...bundled, GITHUB_ACTIONS: "true" });
  expect(result.status).toBe(0);
  const lines = result.stdout.trim().split(/\r?\n/);
  expect(lines).toEqual(
    expect.arrayContaining([
      `::add-mask::${accessKeyId}`,
      `::add-mask::${secretAccessKey}`,
      `::add-mask::${Buffer.from(accessKeyId).toString("base64")}`,
      `::add-mask::${Buffer.from(secretAccessKey).toString("base64")}`,
      `::add-mask::${encodeURIComponent(secretAccessKey).replaceAll("%", "%25")}`,
    ]),
  );
  expect(lines.every((line) => line.startsWith("::add-mask::"))).toBe(true);
  for (const value of Object.values(legacy)) expect(result.stdout).not.toContain(value);
  const fallback = execute("validate", { ...legacy, [stagingSpacesBundle]: "", GITHUB_ACTIONS: "true" });
  expect(fallback.status).toBe(0);
  for (const value of Object.values(legacy)) expect(fallback.stdout).toContain(`::add-mask::${value}`);
  expect(execute("validate", bundled).stdout).toBe("");
});

it.each([
  ["apply", bundled, childCheck],
  ["run", bundled, childCheck],
  ["apply", { ...legacy, [stagingSpacesBundle]: "" }, ""],
])("preserves %s stdout, failure diagnostics and exit status", (mode, env, check) => {
  const result = execute(
    mode,
    env,
    `${check} console.log("runtime Secret unchanged (42 keys)"); console.error("missing required field EXAMPLE"); process.exit(7);`,
  );
  expect(result.status).toBe(7);
  expect(result.stdout).toContain("runtime Secret unchanged (42 keys)");
  expect(result.stderr).toContain("missing required field EXAMPLE");
  expectNoCredentials(result.stdout + result.stderr);
});

it("reports the system error code when the command cannot start", () => {
  const root = mkdtempSync(join(tmpdir(), "staging-runtime-spaces-test-"));
  try {
    const result = spawnSync(process.execPath, [cli, "apply", join(root, "no-such-command")], {
      env: { ...process.env, ...bundled },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not start staging runtime storage command (ENOENT)");
    expectNoCredentials(result.stdout + result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("acts when invoked through a symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "staging-runtime-spaces-test-"));
  try {
    const link = join(root, "linked.mjs");
    symlinkSync(cli, link);
    const result = execute("apply", bundled, `${childCheck} console.log("ran");`, link);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ran");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks the selected staging key and reports a malformed bundle without probing or falling back", async () => {
  const inventory = loadCredentialInventory();
  const entries = inventory.entries.filter(({ name }) => [stagingSpacesBundle, ...stagingSpacesLegacy].includes(name));
  const limited = { ...inventory, entries, scopes: ["staging"], agentTier: null };
  const seen = [];
  const fetch = (url, options) => {
    seen.push({ url, authorization: options.headers.authorization });
    return Promise.resolve(new Response("", { status: 200 }));
  };
  const run = (env) => runLivenessRow({ inventory: limited, scope: "staging", env, fetch });
  const migrated = await run(bundled);
  expect(migrated.results).toEqual([expect.objectContaining({ name: stagingSpacesBundle, verdict: "live" })]);
  expect(seen[0]).toMatchObject({
    url: "https://nyc3.digitaloceanspaces.com/chase-sets-staging-catalog-assets?list-type=2&max-keys=0",
    authorization: expect.stringContaining(accessKeyId),
  });
  const unmigrated = await run(legacy);
  expect(unmigrated.results).toEqual([expect.objectContaining({ name: stagingSpacesLegacy[0], verdict: "live" })]);
  expect(seen[1].authorization).toContain(legacy[stagingSpacesLegacy[0]]);

  const bad = await run({ ...bundled, [stagingSpacesBundle]: JSON.stringify({ accessKeyId }) });
  expect(seen.length).toBe(2);
  expect(bad.results).toEqual([
    expect.objectContaining({ name: stagingSpacesBundle, verdict: "dead", reason: "invalid-bundle" }),
  ]);
  const today = new Date();
  const reportFor = (row, names) =>
    classifyCredentialHealth({
      inventory: limited,
      liveness: { staging: row },
      metadata: {
        environments: { status: "collected", names: ["staging"] },
        scopes: {
          staging: { status: "collected", secrets: names.map((name) => ({ name, updatedAt: today.toISOString() })) },
        },
      },
      now: today,
    });
  expect(reportFor(migrated, [stagingSpacesBundle]).status).toBe("success");
  expect(reportFor(bad, [stagingSpacesBundle, ...stagingSpacesLegacy]).status).toBe("failure");
  expect(reportFor(unmigrated, stagingSpacesLegacy).status).toBe("success");
  expect(reportFor(await run({}), []).status).toBe("warning");
  expectNoCredentials(JSON.stringify([migrated, unmigrated, bad, reportFor(migrated, [stagingSpacesBundle])]));
});

it("wires the staging pair before mutation and only into the two storage-consuming steps, never Helm", () => {
  const workflow = (name) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
  for (const [name, jobName, configuredStep, consumerStep] of [
    [
      "platform-production",
      "deploy-staging",
      "Validate staging configuration",
      "Apply staging Kubernetes runtime secrets",
    ],
    [
      "platform-staging-representative-commerce-state",
      "refresh-representative-commerce-state",
      "Resolve release commit",
      "Run representative commerce state refresh",
    ],
  ]) {
    const jobs = workflow(name).jobs;
    const job = jobs[jobName];
    const validate = job.steps.findIndex(({ name }) => name === "Validate staging runtime storage credentials");
    const configuration = job.steps.findIndex(({ name }) => name === configuredStep);
    const use = job.steps.findIndex(({ name }) => name === consumerStep);
    expect(validate).toBeGreaterThanOrEqual(0);
    expect(configuration).toBeGreaterThan(validate);
    expect(use).toBeGreaterThan(configuration);
    expect(job.environment).toBe("staging");
    expect(job.steps[validate].run).toContain("node scripts/staging-runtime-spaces.mjs validate");
    expect(job.steps[use].run).toMatch(/node scripts\/staging-runtime-spaces\.mjs (apply|run)/);
    for (const [id, definition] of Object.entries(jobs)) {
      const { steps, ...other } = definition;
      expect(JSON.stringify(other)).not.toContain(stagingSpacesBundle);
      for (const [index, step] of steps.entries()) {
        for (const name of [stagingSpacesBundle, ...stagingSpacesLegacy]) {
          if (id === jobName && [validate, use].includes(index)) {
            expect(step.env[name]).toBe(`\${{ secrets.${name} }}`);
            expect(step.run).not.toMatch(/helm|GITHUB_(?:ENV|OUTPUT)/i);
          } else {
            expect(JSON.stringify(step)).not.toContain(name);
          }
        }
      }
    }
    if (name.includes("representative")) {
      const upload = job.steps.find((step) => step.name === "Upload representative commerce selector evidence");
      expect(upload.with.path).toBe(
        "artifacts/representative-commerce-state/representative-commerce-state-evidence.json",
      );
    }
  }
});
