import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
function execute(mode, env, source) {
  const args = source === undefined ? [] : [process.execPath, "-e", source];
  return spawnSync(process.execPath, [cli, mode, ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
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
    const env = { ...legacy, [stagingSpacesBundle]: bundle };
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
});

const childCheck = `
const env = process.env;
const names = ["CATALOG_ASSET_S3", "MARKETPLACE_LISTING_PHOTO_S3"];
if (!names.every(name => env[name + "_ACCESS_KEY_ID"] === ${JSON.stringify(accessKeyId)}
  && env[name + "_SECRET_ACCESS_KEY"] === ${JSON.stringify(secretAccessKey)})) process.exit(3);
if (${JSON.stringify([stagingSpacesBundle, ...stagingSpacesLegacy])}.some(name => name in env)) process.exit(4);
console.log("child ran", env.CATALOG_ASSET_S3_ACCESS_KEY_ID);
console.error("child diagnostic", env.CATALOG_ASSET_S3_SECRET_ACCESS_KEY);
`;

it("keeps even a verbose applier from printing a key or its manifest", () => {
  const result = execute("apply", bundled, childCheck);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("Applied staging runtime Secret.\n");
  expect(result.stderr).toBe("");
});

it("redacts child diagnostics and only publishes evidence checked outside the artifact directory", () => {
  const root = mkdtempSync(join(tmpdir(), "staging-runtime-spaces-test-"));
  try {
    const file = join(root, "publish.json");
    const env = { ...bundled, RUNNER_TEMP: root, REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT: file };
    const child = `${childCheck}
      const fs = require("node:fs");
      const evidencePath = env.REPRESENTATIVE_COMMERCE_STATE_EVIDENCE_OUT;
      if (evidencePath === ${JSON.stringify(file)}) process.exit(5);
      const write = (evidence) => fs.writeFileSync(evidencePath, JSON.stringify(evidence));`;
    const leaking = execute(
      "run",
      env,
      `${child}
      console.error(Buffer.from(env.CATALOG_ASSET_S3_SECRET_ACCESS_KEY).toString("base64"));
      write({ leak: encodeURIComponent(env.CATALOG_ASSET_S3_SECRET_ACCESS_KEY) });`,
    );
    expect(leaking.status).toBe(1);
    expect(leaking.stderr).toContain("was withheld");
    expect(leaking.stdout).toContain("child ran");
    expectNoCredentials(leaking.stdout + leaking.stderr);
    expect(existsSync(file)).toBe(false);

    const safe = execute("run", env, `${child} write({ verdict: "ready" });`);
    expect(safe.status).toBe(0);
    expectNoCredentials(safe.stdout + safe.stderr);
    expect(readFileSync(file, "utf8")).toBe('{"verdict":"ready"}');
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
    expect(job.steps[validate].run).toContain('staging-runtime-spaces.mjs" validate');
    expect(job.steps[use].run).toMatch(/staging-runtime-spaces\.mjs" (apply|run)/);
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
