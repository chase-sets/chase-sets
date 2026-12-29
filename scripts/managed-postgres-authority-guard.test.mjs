import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const guardEntrypoint = join(repositoryRoot, "scripts", "managed-postgres-authority-guard.mjs");
const fixtureRoots = [];
const arbitraryWorkflowPath = ".github/workflows/asteroid-field/unfamiliar-probe.yaml";
const canonicalActionTarget = "./.github/actions/export-managed-postgres-authority";
const canonicalActionPath = ".github/actions/export-managed-postgres-authority/action.yml";
const rootSecretNames = ["SPACES_ACCESS_ID", "SPACES_SECRET_KEY", "DIGITALOCEAN_ACCESS_TOKEN"];
const constrainedStackSize = 68;
const largePaddingFileCount = 12_000;
const smallPaddingFileCount = 64;
const probeUses = "synthetic/authority-probe@v1";
const lifecycleProbePath = "lifecycle/probe.mjs";
const lifecycleStep = { name: "Lifecycle probe", run: `node ./${lifecycleProbePath}` };
const benignLifecycleSource = 'export const target = "postgresqx://lifecycle.invalid/db";\n';
const materialLifecycleSource = 'export const target = "postgresql://lifecycle.invalid/db";\n';
const longerMaterialLifecycleSource = 'export const target = "postgresql://lifecycle.invalid/database";\n';
const pinnedLifecycleTime = new Date("2001-02-03T04:05:06.000Z");
const producerActionSource =
  "name: Export managed Postgres authority\ninputs:\n  environment:\n    required: true\n  contexts:\n    required: false\n  connection-mode:\n    required: false\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: node ./scripts/terraform-state-database-urls.mjs\n";

afterEach(async () => {
  await Promise.all(fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("managed Postgres authority guard real entrypoint", () => {
  it("P1 passes the live repository with exact ingress and YAML coverage", async () => {
    const result = await runGuard(repositoryRoot);

    expect(result.exitCode).toBe(0);
    expect(result.report.violations).toEqual([]);
    expect(result.report.ingressCoverage).toMatch(/^\d+\/\d+$/);
    expect(result.report.yamlCoverage).toMatch(/^\d+\/\d+$/);
    expect(result.report.grantedIngressCount).toBe(result.report.totalIngressCount);
    expect(result.report.scannedYamlFileCount).toBe(result.report.totalYamlFileCount);
    expect(result.stdout).not.toContain('"source"');
  });

  it("P2 accepts a canonical boundary consumer at an arbitrary workflow path", async () => {
    const root = await createFixture();

    const result = await runGuard(root);

    expect(result.exitCode).toBe(0);
    expect(result.report.violations).toEqual([]);
    expect(result.report.boundaryConsumerCount).toBe(1);
    expect(result.report.ingressCoverage).toBe("3/3");
  });

  describe("large subtree discovery", () => {
    let root;
    let fixture;

    beforeAll(async () => {
      root = await createFixture({ registerForCleanup: false });
      fixture = await addSyntheticDiscoverySubtree(root, largePaddingFileCount);
    });

    afterAll(async () => {
      if (root) {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("completes exact discovery beyond the constrained engine argument-spread limit", async () => {
      const preloadRoot = await mkdtemp(join(tmpdir(), "mpa-spread-calibration-"));
      const preload = join(preloadRoot, "spread-overflow-calibration.cjs");
      const spreadOverflowMarker = `authority-spread-overflow:${fixture.overflowingSubtreeFileCount}`;
      await write(
        preload,
        `let overflowed = false;
try {
  const files = [];
  const discoveredFiles = new Array(${fixture.overflowingSubtreeFileCount});
  files.push(...discoveredFiles);
} catch (error) {
  if (!(error instanceof RangeError)) throw error;
  overflowed = true;
}
if (!overflowed) throw new Error("array spread calibration did not overflow");
process.stderr.write(${JSON.stringify(`${spreadOverflowMarker}\n`)});
`,
      );
      try {
        const result = await runGuard(root, { stackSize: constrainedStackSize, preload });
        expect(result.stderr).toBe(`${spreadOverflowMarker}\n`);
        expectExactSyntheticActionDiscovery(result, fixture.actionPaths);
      } finally {
        await rm(preloadRoot, { recursive: true, force: true });
      }
    });

    it("retains the same exact discovery at the default stack size", async () => {
      const result = await runGuard(root);

      expect(result.stderr).toBe("");
      expectExactSyntheticActionDiscovery(result, fixture.actionPaths);
    });
  });

  it("completes the exact below-threshold control at the constrained stack size", async () => {
    const root = await createFixture();
    const fixture = await addSyntheticDiscoverySubtree(root, smallPaddingFileCount);

    const result = await runGuard(root, { stackSize: constrainedStackSize });

    expect(result.stderr).toBe("");
    expectExactSyntheticActionDiscovery(result, fixture.actionPaths);
  });

  it.each([
    {
      label: "N1 Node pg alias",
      path: "nebula/alias/quiet-client.mjs",
      source: 'import postgres from "pg"; new postgres.Pool({ connectionString: process.env.DATABASE_URL });',
    },
    {
      label: "N2 wrapper",
      path: "nebula/wrapper/through-another-layer.mjs",
      source: 'import { connect } from "./adapter.mjs"; await connect();',
      extraFiles: {
        "nebula/wrapper/adapter.mjs": 'export async function connect() { return import("pg"); }',
      },
    },
    {
      label: "N3 dynamic import",
      path: "nebula/dynamic/runtime-choice.mjs",
      source: "const moduleName = process.argv[2]; await import(moduleName);",
    },
    {
      label: "N4 renamed file",
      path: "never-before-used/constellation/fresh-name-947.mjs",
      source: 'process.stdout.write("consumer spelling is intentionally irrelevant");',
    },
  ])(
    "$label fails on authority ingress without recognizing consumer spelling",
    async ({ path, source, extraFiles }) => {
      const root = await createFixture({
        additionalSteps: [
          {
            name: "Opaque consumer",
            env: { DIGITALOCEAN_ACCESS_TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}" },
            run: `node ./${path}`,
          },
        ],
        files: { [path]: source, ...extraFiles },
      });

      const result = await runGuard(root);

      expect(result.exitCode).toBe(1);
      expect(codes(result.report)).toContain("secret-grant-missing");
    },
  );

  it("N5 rejects historical direct psql downgrade through inline workflow discovery", async () => {
    const root = await createFixture({
      additionalSteps: [
        {
          name: "Unfamiliar inline command",
          run: "psql 'postgresql://synthetic-user:synthetic-password@example.test/example?sslmode=require'",
        },
      ],
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toEqual(expect.arrayContaining(["connection-material", "tls-downgrade"]));
    expect(result.stdout).not.toContain("synthetic-password");
    expect(result.stdout).not.toContain("postgresql://");
  });

  it("treats only the exact Compose preview alias as a local Postgres URL", async () => {
    const composeUrl =
      "postgresql://postgres:postgres@chase-sets-platform-chase-sets-platform-preview-postgres:5432/chase_sets?sslmode=disable";
    const otherReleaseUrl =
      "postgresql://postgres:postgres@chase-sets-pr-7-chase-sets-platform-preview-postgres:5432/chase_sets?sslmode=disable";
    const root = await createFixture({
      additionalSteps: [
        { name: "Compose smoke", run: "node ./compose/smoke.mjs" },
        { name: "Other release", run: "node ./compose/other-release.mjs" },
      ],
      files: {
        "compose/smoke.mjs": `export const url = ${JSON.stringify(composeUrl)};\n`,
        "compose/other-release.mjs": `export const url = ${JSON.stringify(otherReleaseUrl)};\n`,
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(result.report.violations).toEqual([
      {
        code: "connection-material",
        file: "compose/other-release.mjs",
        jobId: "probe",
        stepAnchor: "name:Other release",
      },
    ]);
  });

  it("classifies each Postgres URL on its own and exempts only an exact local host's own TLS mode", async () => {
    const localUrl = "postgresql://postgres@localhost/chase_sets";
    const root = await createFixture({
      additionalSteps: [
        {
          name: "Mixed URLs",
          run: 'echo "postgresql://synthetic@chase-sets-platform-chase-sets-platform-preview-postgres/db" "postgresql://synthetic-managed.invalid/db?sslmode=require"',
        },
        { name: "Alias suffix", run: "node ./urls/alias-suffix.mjs" },
        { name: "Postgres suffix", run: "node ./urls/postgres-suffix.mjs" },
        { name: "Redirected local URL", run: "node ./urls/redirected.mjs" },
        { name: "Standalone downgrade", run: "node ./urls/standalone-downgrade.mjs" },
        { name: "Local TLS mode", run: "node ./urls/local-tls-mode.mjs" },
      ],
      files: {
        "urls/alias-suffix.mjs":
          'export const url = "postgresql://synthetic-chase-sets-platform-chase-sets-platform-preview-postgres/db";\n',
        "urls/postgres-suffix.mjs": 'export const url = "postgresql://synthetic-managed-postgres/db";\n',
        "urls/redirected.mjs": `export const url = "${localUrl}?host=synthetic-managed.invalid";\n`,
        "urls/standalone-downgrade.mjs": `export const url = "${localUrl}";\nexport const ssl = { rejectUnauthorized: false };\n`,
        "urls/local-tls-mode.mjs": `export const url = "${localUrl}?sslmode=require";\n`,
      },
    });

    const result = await runGuard(root);

    const finding = (code, file, stepAnchor) => ({ code, file, jobId: "probe", stepAnchor });
    expect(result.exitCode).toBe(1);
    expect(result.report.violations).toEqual([
      finding("connection-material", arbitraryWorkflowPath, "name:Mixed URLs"),
      finding("connection-material", "urls/alias-suffix.mjs", "name:Alias suffix"),
      finding("connection-material", "urls/postgres-suffix.mjs", "name:Postgres suffix"),
      finding("connection-material", "urls/redirected.mjs", "name:Redirected local URL"),
      finding("tls-downgrade", arbitraryWorkflowPath, "name:Mixed URLs"),
      finding("tls-downgrade", "urls/standalone-downgrade.mjs", "name:Standalone downgrade"),
    ]);
  });

  it("N6 rejects a Docker action in a boundary-authorized job", async () => {
    const root = await createFixture({
      additionalSteps: [{ name: "Containerized consumer", uses: "docker://postgres:17" }],
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("docker-consumer-unsupported");
  });

  it("N7 discovers an indirect package client and independently rejects its root-secret ingress", async () => {
    const root = await createFixture({
      packageScripts: { "orbital:probe": "node ./quasar/indirect/assemble.mjs" },
      additionalSteps: [
        {
          name: "Indirect client",
          env: { DIGITALOCEAN_ACCESS_TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}" },
          run: "pnpm run orbital:probe",
        },
      ],
      files: {
        "quasar/indirect/assemble.mjs":
          "const connection = { PGHOST: process.env.PGHOST, PGUSER: process.env.PGUSER }; console.log(Boolean(connection));",
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toEqual(expect.arrayContaining(["connection-material", "secret-grant-missing"]));
  });

  it("N8 rejects a newly added workflow secret ingress without a grant", async () => {
    const root = await createFixture({
      files: {
        ".github/workflows/unmapped/new-arrival.yml": workflowSource([
          {
            name: "New grant",
            env: { SOME_NEW_SECRET: "${{ secrets.SOME_NEW_SECRET }}" },
            run: 'echo "redacted"',
          },
        ]),
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("secret-grant-missing");
  });

  it("scans the source of a bundled production command, and only for the service bundler's own output", async () => {
    const build = "node ../../scripts/bundle-node-service.mjs service";
    const launcher = "node --enable-source-maps dist/seed.js";
    const benign = 'export const target = "postgresql://localhost:5432/db";\n';
    const scan = async ({ scripts, files }) => {
      const root = await createFixture({
        additionalSteps: [{ name: "Seed", run: "pnpm --filter synthetic-service run seed:production" }],
        files: {
          "package.json": JSON.stringify({ name: "synthetic-root", workspaces: ["deployables/*"] }),
          "deployables/service/package.json": JSON.stringify({ name: "synthetic-service", scripts }),
          ...files,
        },
      });
      return codes((await runGuard(root)).report);
    };
    const source = "deployables/service/src/seed.ts";
    const bundled = { build, "seed:production": launcher };

    expect(await scan({ scripts: bundled, files: { [source]: benign } })).toEqual([]);
    expect(await scan({ scripts: bundled, files: { [source]: materialLifecycleSource } })).toEqual([
      "connection-material",
    ]);
    // A leftover local build must not stand in for the source.
    expect(
      await scan({
        scripts: bundled,
        files: { [source]: materialLifecycleSource, "deployables/service/dist/seed.js": benign },
      }),
    ).toEqual(["connection-material"]);
    expect(await scan({ scripts: bundled, files: {} })).toEqual(["referenced-executable-missing"]);
    for (const scripts of [
      { "seed:production": launcher },
      { build: `${build} && node ./own-build.mjs`, "seed:production": launcher },
      { build, "seed:production": "node --enable-source-maps dist/other.js" },
    ]) {
      expect(await scan({ scripts, files: { [source]: benign } })).toEqual(["referenced-executable-missing"]);
    }
  });

  it("N9 rejects a stale grant after its workflow is deleted", async () => {
    const root = await createFixture({
      extraGrants: [
        grant({
          file: ".github/workflows/deleted/vanished.yml",
          jobId: "probe",
          stepAnchor: "name:Former grant",
          secretName: "FORMER_SECRET",
          purpose: "application-runtime",
        }),
      ],
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(result.report.violations).toEqual([
      {
        code: "authority-source-invalid",
        file: ".github/authority/vanished/probe.json",
        reason: "no such workflow",
      },
    ]);
  });

  it("N10 rejects a second producer target claiming the boundary purpose", async () => {
    const secondTarget = "./odd-capabilities/second-exporter";
    const secondAnchor = `uses:${secondTarget}`;
    const root = await createFixture({
      additionalSteps: [
        {
          uses: secondTarget,
          env: {
            AWS_ACCESS_KEY_ID: "${{ secrets.SPACES_ACCESS_ID }}",
            AWS_SECRET_ACCESS_KEY: "${{ secrets.SPACES_SECRET_KEY }}",
            DIGITALOCEAN_ACCESS_TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
          },
        },
      ],
      files: {
        "odd-capabilities/second-exporter/action.yml":
          "name: second exporter\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo bounded\n",
      },
      extraGrants: rootSecretNames.map((secretName) =>
        grant({ stepAnchor: secondAnchor, secretName, purpose: "managed-postgres-boundary" }),
      ),
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("boundary-producer-duplicate");
  });

  it("N11 rejects root authority widened to workflow scope", async () => {
    const root = await createFixture({
      workflowEnv: { DIGITALOCEAN_ACCESS_TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}" },
      extraGrants: [
        grant({
          stepAnchor: "workflow",
          secretName: "DIGITALOCEAN_ACCESS_TOKEN",
          purpose: "digitalocean-ops",
        }),
      ],
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("secret-scope-too-wide");
  });

  it.each([
    ["by path", `${canonicalActionTarget}/`],
    ["pinned", `Chase-Sets/chase-sets/${canonicalActionTarget.slice(2)}@${"a".repeat(40)}`],
  ])(
    "requires CA cleanup and refuses Docker actions beside the export action %s, whatever its purpose",
    async (_form, uses) => {
      const file = ".github/workflows/relabelled.yml";
      const root = await createFixture({
        files: {
          [file]: JSON.stringify({
            on: "workflow_dispatch",
            jobs: {
              probe: {
                steps: [
                  { uses, env: { TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}" } },
                  { name: "Containerized consumer", uses: "docker://postgres:17" },
                ],
              },
            },
          }),
        },
        extraGrants: [grant({ file, stepAnchor: `uses:${uses}`, purpose: "digitalocean-ops" })],
      });

      const { exitCode, report } = await runGuard(root);

      expect(exitCode).toBe(1);
      expect(report.violations).toEqual([
        { code: "docker-consumer-unsupported", file, jobId: "probe", stepAnchor: "uses:docker://postgres:17" },
        { code: "missing-ca-cleanup", file, jobId: "probe", stepAnchor: `uses:${uses}` },
      ]);
    },
  );

  it("refuses a granted secret in job env outside the listed jobs, and a root secret in those too", async () => {
    const listed = ".github/workflows/platform-staging-admin-smoke.yml";
    const other = ".github/workflows/other.yml";
    const jobs = [
      { file: other, jobId: "probe", secretNames: ["STRIPE_SECRET_KEY", "GITHUB_TOKEN"] },
      { file: listed, jobId: "staging-admin-smoke-evidence", secretNames: ["SOME_SECRET", "GITHUB_TOKEN"] },
      { file: listed, jobId: "combined-parcel-probe", secretNames: ["GITHUB_TOKEN"] },
    ];
    const report = async () => {
      const files = {};
      for (const { file, jobId, secretNames } of jobs) {
        const env = Object.fromEntries(secretNames.map((name) => [name, `\${{ secrets.${name} }}`]));
        files[file] ??= { on: "workflow_dispatch", jobs: {} };
        files[file].jobs[jobId] = { env, steps: [] };
      }
      const root = await createFixture({
        files: Object.fromEntries(Object.entries(files).map(([file, workflow]) => [file, JSON.stringify(workflow)])),
        extraGrants: jobs.flatMap(({ secretNames, ...job }) =>
          secretNames.map((secretName) => grant({ ...job, stepAnchor: "job", secretName })),
        ),
      });
      return (await runGuard(root)).report.violations;
    };
    const refused = ({ file, jobId }) => ({ code: "secret-scope-too-wide", file, jobId, stepAnchor: "job" });

    expect(await report()).toEqual([refused(jobs[0])]);
    jobs[1].secretNames.push("SPACES_SECRET_KEY");
    jobs[2].secretNames.push("SOME_SECRET");
    expect(await report()).toEqual([refused(jobs[0]), refused(jobs[2]), refused(jobs[1])]);
  });

  it.each([
    ["a service", { services: { database: { image: "postgres", env: { VALUE: "${{ secrets.SOME_SECRET }}" } } } }],
    ["an output", { outputs: { value: "${{ secrets.SOME_SECRET }}" } }],
  ])("refuses a secret granted for a listed job's env in %s of that job", async (_label, elsewhere) => {
    const file = ".github/workflows/platform-staging-admin-smoke.yml";
    const jobId = "staging-admin-smoke-evidence";
    const env = { VALUE: "${{ secrets.SOME_SECRET }}" };
    const root = await createFixture({
      files: {
        [file]: JSON.stringify({ on: "workflow_dispatch", jobs: { [jobId]: { env, ...elsewhere, steps: [] } } }),
      },
      extraGrants: [grant({ file, jobId, stepAnchor: "job", secretName: "SOME_SECRET" })],
    });

    const { report } = await runGuard(root);

    expect(report.violations).toEqual([{ code: "secret-scope-too-wide", file, jobId, stepAnchor: "job" }]);
  });

  it("refuses a granted secret in a pull request workflow, or one it calls, outside the two preview jobs", async () => {
    const secretNames = ["STRIPE_SECRET_KEY", "GITHUB_TOKEN"];
    const job = {
      steps: secretNames.map((name) => ({ name: "Read", env: { VALUE: `\${{ secrets.${name} }}` }, run: "true" })),
    };
    const call = (file) => ({ uses: `./.github/workflows/${file}` });
    const pinnedCall = (file) => ({ uses: `chase-sets/chase-sets/.github/workflows/${file}@${"a".repeat(40)}` });
    const workflows = {
      "called.yml": { on: { workflow_call: {} }, jobs: { nested: pinnedCall("nested.yml") } },
      "manual.yml": { on: "workflow_dispatch", jobs: { probe: job } },
      "nested.yml": { on: { workflow_call: {} }, jobs: { probe: job } },
      "platform-pr.yml": {
        on: { pull_request: {}, merge_group: {} },
        jobs: { "docker-image": job, "preview-deploy-smoke": job, probe: job, call: call("called.yml") },
      },
      "target.yml": { on: "pull_request_target", jobs: { probe: job } },
      "trigger-list.yml": { on: ["push", "pull_request"], jobs: { probe: job } },
    };
    const entries = Object.entries(workflows).map(([name, workflow]) => [`.github/workflows/${name}`, workflow]);
    const root = await createFixture({
      files: Object.fromEntries(entries.map(([file, workflow]) => [file, JSON.stringify(workflow)])),
      extraGrants: entries.flatMap(([file, { jobs }]) =>
        Object.keys(jobs)
          .filter((jobId) => jobs[jobId] === job)
          .flatMap((jobId) =>
            secretNames.map((secretName, index) =>
              grant({ file, jobId, stepAnchor: ["name:Read", "name:Read#2"][index], secretName }),
            ),
          ),
      ),
    });

    const { exitCode, report } = await runGuard(root);

    expect(exitCode).toBe(1);
    expect(report.violations).toEqual(
      ["nested.yml", "platform-pr.yml", "target.yml", "trigger-list.yml"].map((name) => ({
        code: "pull-request-secret-forbidden",
        file: `.github/workflows/${name}`,
        jobId: "probe",
        stepAnchor: "name:Read",
      })),
    );
  });

  it("refuses every secrets reference that is not the plain dot form", async () => {
    const steps = [
      ["single-quoted index", { env: { VALUE: "${{ secrets['SOME_SECRET'] }}" } }],
      ["double-quoted index", { env: { VALUE: '${{ secrets["SOME_SECRET"] }}' } }],
      ["computed index", { env: { VALUE: "${{ secrets[format('{0}_TOKEN', matrix.name)] }}" } }],
      ["spaced index", { env: { VALUE: "${{ secrets [ 'SOME_SECRET' ] }}" } }],
      ["spaced dot", { env: { VALUE: "${{ secrets . SOME_SECRET }}" } }],
      ["dot on the next line", { env: { VALUE: "${{ secrets\n.SOME_SECRET }}" } }],
      ["whole context as JSON", { run: "echo '${{ toJSON(secrets) }}'" }],
      ["bare function argument", { with: { value: "${{ contains(secrets, 'x') }}" } }],
      ["bare context", { env: { VALUE: "${{secrets}}" } }],
      ["wildcard", { env: { VALUE: "${{ join(secrets.*, ',') }}" } }],
      ["upper-case context", { env: { VALUE: "${{ SECRETS.SOME_SECRET }}" } }],
      ["mixed-case context", { env: { VALUE: "${{ Secrets['SOME_SECRET'] }}" } }],
      ["hyphenated name", { env: { VALUE: "${{ secrets.some-secret }}" } }],
      ["after a string holding braces", { env: { VALUE: "${{ format('}} it''s {0}', toJSON(secrets)) }}" } }],
      ["second expression", { run: "echo ${{ github.sha }} ${{ toJSON(secrets) }}" }],
      ["shell comment expression", { run: "# ${{ toJSON(secrets) }}\ntrue" }],
      ["bare condition", { if: "contains(toJSON(secrets), 'x')", run: "true" }],
      ["wrapped condition", { if: "${{ secrets['SOME_SECRET'] != '' }}", run: "true" }],
      ["mapping key", { env: { "${{ toJSON(secrets) }}": "x" } }],
      ["nested excluded key", { with: { secrets: "${{ toJSON(secrets) }}" } }],
    ].map(([name, step]) => ({ name, ...step }));
    const workflowPath = ".github/workflows/forms/steps.yml";
    const scopesPath = ".github/workflows/forms/scopes.yml";
    const actionPath = "forms/action.yml";
    const whole = "${{ toJSON(secrets) }}";
    const root = await createFixture({
      files: {
        [workflowPath]: workflowSource(steps),
        [scopesPath]: JSON.stringify({
          on: "workflow_dispatch",
          env: { jobs: whole },
          jobs: {
            condition: { if: "secrets['SOME_SECRET'] != ''", steps: [] },
            environment: { env: { steps: whole }, steps: [] },
            mapped: { uses: "./.github/workflows/receiver.yml", secrets: { value: whole } },
            text: { uses: "./.github/workflows/receiver.yml", secrets: whole },
          },
        }),
        ".github/workflows/receiver.yml": JSON.stringify({ on: { workflow_call: {} }, jobs: {} }),
        [actionPath]: JSON.stringify({
          name: "forms",
          outputs: { value: { value: whole } },
          runs: { using: "composite", steps: [{ name: "Dump", shell: "bash", run: `echo '${whole}'` }] },
        }),
      },
    });

    const { exitCode, report } = await runGuard(root);

    const refused = (file, jobId, stepAnchor) => `secret-reference-form-forbidden ${file} ${jobId} ${stepAnchor}`;
    expect(exitCode).toBe(1);
    expect(report.violations.map((entry) => Object.values(entry).join(" ")).sort()).toEqual(
      [
        ...steps.map(({ name }) => refused(workflowPath, "probe", `name:${name}`)),
        refused(scopesPath, "workflow", "workflow"),
        refused(scopesPath, "condition", "job"),
        refused(scopesPath, "environment", "job"),
        refused(scopesPath, "mapped", "uses:./.github/workflows/receiver.yml"),
        refused(scopesPath, "text", "uses:./.github/workflows/receiver.yml"),
        refused(actionPath, "action", "action"),
        refused(actionPath, "action", "name:Dump"),
        // The grant check also reads the part of a hyphenated name before the hyphen.
        `secret-grant-missing ${workflowPath} probe name:hyphenated name`,
      ].sort(),
    );
  });

  it("allows the plain dot form and the word secrets outside the secrets context", async () => {
    const steps = [
      { name: "Plain", env: { VALUE: "${{ secrets.SOME_SECRET }}" } },
      { name: "Unspaced", env: { VALUE: "${{secrets.SOME_SECRET||''}}" } },
      { name: "Condition", if: "secrets.SOME_SECRET != ''", run: "true" },
      { name: "Apply runtime secrets", run: "# secrets['X'], toJSON(secrets) and secrets.*\nls /var/run/secrets/app" },
      { name: "Strings", env: { VALUE: "${{ format('secrets[{0}] it''s secrets', github.sha) }} secrets" } },
      { name: "String condition", if: "github.event_name == 'secrets'", run: "true" },
      { name: "Mixed condition", if: "${{ always() }} secrets", run: "true" },
      {
        name: "Properties",
        env: { VALUE: "${{ steps.runtime_secrets.outcome || inputs.secrets || env.my-secrets }}" },
      },
      { name: "Plain keys", with: { secrets: "none", if: "no secrets here" } },
    ];
    const root = await createFixture({
      additionalSteps: steps,
      files: {
        "forms/action.yml": JSON.stringify({
          name: "secrets",
          description: "Reads secrets",
          runs: { using: "node20" },
        }),
      },
      extraGrants: steps
        .slice(0, 3)
        .map(({ name }) => grant({ stepAnchor: `name:${name}`, secretName: "SOME_SECRET" })),
    });

    const { exitCode, report } = await runGuard(root);

    expect(report.violations).toEqual([]);
    expect(exitCode).toBe(0);
    expect(report.ingressCoverage).toBe("6/6");
  });

  it("N12 forbids secrets inherit on reusable workflows", async () => {
    const root = await createFixture({
      files: {
        ".github/workflows/reusable/receiver.yml":
          "name: receiver\non:\n  workflow_call:\njobs:\n  receive:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo bounded\n",
        ".github/workflows/reusable/caller.yml":
          "name: caller\non: workflow_dispatch\njobs:\n  call:\n    uses: ./.github/workflows/reusable/receiver.yml\n    secrets: inherit\n",
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("secrets-inherit-forbidden");
  });

  it.each([
    {
      label: "malformed YAML",
      code: "yaml-parse-failed",
      files: { ".github/workflows/nonstandard/broken.yml": "name: [unterminated" },
    },
    {
      label: "missing local action",
      code: "referenced-executable-missing",
      files: {
        ".github/workflows/nonstandard/missing-action.yml": workflowSource([
          { name: "Missing action", uses: "./somewhere-that-does-not-exist" },
        ]),
      },
    },
  ])("N13 fails closed for $label through full discovery", async ({ code, files }) => {
    const root = await createFixture({ files });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain(code);
    if (code === "yaml-parse-failed") {
      expect(result.report.violations).toEqual([
        unparsedWorkflow(".github/workflows/nonstandard/broken.yml"),
        {
          code: "yaml-parse-failed",
          file: ".github/workflows/nonstandard/broken.yml",
        },
      ]);
      expect(codes(result.report)).not.toContain("authority-scan-failed");
    }
  });

  it("reports a non-YAML scanner failure without exposing its cause", async () => {
    const root = await mkdtemp(join(tmpdir(), "mpa-private-root-"));
    fixtureRoots.push(root);
    const pathToken = "private-path-token-8041";
    const contentsToken = "private-file-contents-8041";
    const environmentToken = "private-environment-value-8041";
    const repositoryFile = join(root, pathToken);
    await writeFile(repositoryFile, contentsToken, "utf8");

    const result = await runGuard(repositoryFile, {
      env: { AUTHORITY_GUARD_PRIVATE_VALUE: environmentToken },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.report).toEqual({
      schemaVersion: 1,
      totalYamlFileCount: 0,
      scannedYamlFileCount: 0,
      yamlCoverage: "0/0",
      totalIngressCount: 0,
      grantedIngressCount: 0,
      ingressCoverage: "0/0",
      violations: [{ code: "authority-scan-failed" }],
    });
    for (const privateValue of [pathToken, contentsToken, environmentToken, "ENOTDIR", "RangeError", "scandir"]) {
      expect(result.stdout).not.toContain(privateValue);
    }
    expect(result.report.violations[0]).not.toHaveProperty("cause");
    expect(result.report.violations[0]).not.toHaveProperty("file");
  });

  it("enumerates unreachable action manifests at arbitrary non-vocabulary paths", async () => {
    const root = await createFixture({
      files: {
        "unfamiliar-zone/orphaned-capability/action.yaml":
          "name: orphaned\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: psql 'postgresql://redacted@example.test/db'\n",
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("connection-material");
  });

  it("fails closed for an unpinned remote action", async () => {
    const root = await createFixture({
      additionalSteps: [{ name: "Unpinned", uses: "owner/action@v1" }],
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(codes(result.report)).toContain("uses-kind-unknown");
  });

  it("discovers each workflow and action manifest once at nested, hidden, ignored, generated, untracked and mixed-case paths", async () => {
    const root = await createFixture({
      files: {
        ".gitignore": "ignored-capabilities/\n",
        ".github/workflows/deep/er/nest/nested-probe.yml": probeWorkflowSource(),
        ".github/workflows/action.yml": probeWorkflowSource(),
        ".github/workflows/upper-extension.YML": probeWorkflowSource(),
        ".github/workflows/notes.txt": "not a workflow\n",
        ".hidden-capabilities/probe/action.yaml": probeActionSource(),
        "ignored-capabilities/probe/action.yml": probeActionSource(),
        "generated/dist/probe/Action.YML": probeActionSource(),
        "untracked/probe/ACTION.yaml": probeActionSource(),
        "excluded/node_modules/probe/action.yml": probeActionSource(),
        "excluded/.pnpm/probe/action.yml": probeActionSource(),
        "decoys/probe/action.yml.disabled": probeActionSource(),
        "decoys/probe/composite-action.yml": probeActionSource(),
        "decoys/action.yml/README.md": "a directory named like a manifest\n",
      },
    });
    await write(join(root, ".git/capabilities/action.yml"), probeActionSource());
    await symlink(join(root, ".hidden-capabilities"), join(root, "linked-capabilities"), "junction");

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(result.report).toEqual(
      baseFixtureReport({
        workflowFileCount: 3,
        actionManifestFileCount: 5,
        totalYamlFileCount: 8,
        scannedYamlFileCount: 8,
        yamlCoverage: "8/8",
        violations: [
          probeViolation(".github/workflows/action.yml", "probe"),
          probeViolation(".github/workflows/deep/er/nest/nested-probe.yml", "probe"),
          probeViolation(".hidden-capabilities/probe/action.yaml", "action"),
          probeViolation("generated/dist/probe/Action.YML", "action"),
          probeViolation("ignored-capabilities/probe/action.yml", "action"),
          probeViolation("untracked/probe/ACTION.yaml", "action"),
        ],
      }),
    );
  });

  it("discovers a workflows root that root traversal reaches only through a link", async () => {
    const root = await createFixture();
    await rename(join(root, ".github/workflows"), join(root, "linked-workflows-target"));
    await symlink(join(root, "linked-workflows-target"), join(root, ".github/workflows"), "junction");

    const result = await runGuard(root);

    expect(result.exitCode).toBe(0);
    expect(result.report).toEqual(baseFixtureReport());
  });

  describe("fresh input reads across invocations", () => {
    let root;
    let probe;
    let initial;

    beforeAll(async () => {
      root = await createFixture({
        registerForCleanup: false,
        additionalSteps: [lifecycleStep],
        files: { [lifecycleProbePath]: benignLifecycleSource },
      });
      probe = join(root, lifecycleProbePath);
      await restoreLifecycleProbe(probe);
      initial = await runGuard(root);
    });

    afterAll(async () => {
      if (root) {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("starts from the exact clean report", () => {
      expect(initial.exitCode).toBe(0);
      expect(initial.report).toEqual(baseFixtureReport({ scannedExecutableSurfaceCount: 4 }));
    });

    it("re-reads a changed executable", async () => {
      await writeFile(probe, longerMaterialLifecycleSource, "utf8");
      const changed = await runGuard(root);
      await restoreLifecycleProbe(probe);

      expect(changed.exitCode).toBe(1);
      expect(changed.report).toEqual({
        ...initial.report,
        violations: [lifecycleViolation("connection-material", lifecycleProbePath)],
      });
      expect(changed.stdout).not.toContain("postgresql://");
    });

    it("re-reads a same-length change that keeps size and modification time", async () => {
      const before = await stat(probe);
      await writeFile(probe, materialLifecycleSource, "utf8");
      await utimes(probe, pinnedLifecycleTime, pinnedLifecycleTime);
      const after = await stat(probe);
      const changed = await runGuard(root);
      await restoreLifecycleProbe(probe);

      expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
      expect(changed.exitCode).toBe(1);
      expect(changed.report).toEqual({
        ...initial.report,
        violations: [lifecycleViolation("connection-material", lifecycleProbePath)],
      });
    });

    it("reports a deleted executable as missing", async () => {
      await rm(probe);
      const deleted = await runGuard(root);
      await restoreLifecycleProbe(probe);

      expect(deleted.exitCode).toBe(1);
      expect(deleted.report).toEqual({
        ...initial.report,
        scannedExecutableSurfaceCount: 3,
        violations: [lifecycleViolation("referenced-executable-missing", arbitraryWorkflowPath)],
      });
    });

    it("discovers an added action manifest", async () => {
      const addedAction = "lifecycle/added-capability/action.yml";
      await write(join(root, addedAction), probeActionSource());
      const added = await runGuard(root);
      await rm(join(root, addedAction));

      expect(added.exitCode).toBe(1);
      expect(added.report).toEqual({
        ...initial.report,
        actionManifestFileCount: 2,
        totalYamlFileCount: 3,
        scannedYamlFileCount: 3,
        yamlCoverage: "3/3",
        violations: [probeViolation(addedAction, "action")],
      });
    });

    it("returns the exact initial result once every input is restored", async () => {
      const restored = await runGuard(root);

      expect(restored).toEqual(initial);
    });
  });

  it("fails closed for each malformed or unbounded YAML input without exposing its contents", async () => {
    const root = await createFixture({
      files: {
        ".github/workflows/alias-flood.yml": `anchor: &shared [1]\nflood: [${Array.from({ length: 101 }, () => "*shared").join(", ")}]\n`,
        ".github/workflows/broken-syntax.yml": "name: [unterminated-private-token",
        ".github/workflows/duplicate-keys.yml": "name: first\nname: second\n",
        ".github/workflows/empty.yml": "",
        ".github/workflows/scalar.yaml": "scalar-private-token\n",
        ".github/workflows/zz-valid-probe.yml": probeWorkflowSource(),
        ".hidden-capabilities/list/action.yaml": "- list-private-token\n- second\n",
      },
    });

    const result = await runGuard(root);

    expect(result.exitCode).toBe(1);
    expect(result.report).toEqual(
      baseFixtureReport({
        workflowFileCount: 2,
        totalYamlFileCount: 9,
        scannedYamlFileCount: 3,
        yamlCoverage: "3/9",
        violations: [
          ...["alias-flood", "broken-syntax", "duplicate-keys"].map((name) =>
            unparsedWorkflow(`.github/workflows/${name}.yml`),
          ),
          probeViolation(".github/workflows/zz-valid-probe.yml", "probe"),
          ...[
            ".github/workflows/alias-flood.yml",
            ".github/workflows/broken-syntax.yml",
            ".github/workflows/duplicate-keys.yml",
            ".github/workflows/empty.yml",
            ".github/workflows/scalar.yaml",
            ".hidden-capabilities/list/action.yaml",
          ].map((file) => ({ code: "yaml-parse-failed", file })),
        ],
      }),
    );
    for (const privateValue of ["private-token", "*shared"]) {
      expect(result.stdout).not.toContain(privateValue);
    }
  });

  it.each([
    { uses: 2, granted: true, exitCode: 0, ingressCoverage: "5/5" },
    { uses: 2, granted: false, exitCode: 1, ingressCoverage: "3/5", code: "secret-grant-missing" },
    { uses: 0, granted: true, exitCode: 1, ingressCoverage: "3/3", code: "secret-grant-unused" },
  ])(
    "reconciles $uses uses of one secret in a step, granted: $granted",
    async ({ uses, granted, exitCode, ingressCoverage, code }) => {
      const stepAnchor = "name:Repeated use";
      const env = Object.fromEntries(
        ["FIRST_COPY", "SECOND_COPY"].slice(0, uses).map((name) => [name, "${{ secrets.REPEATED_PRIVATE_SECRET }}"]),
      );
      const root = await createFixture({
        additionalSteps: [{ name: "Repeated use", env: { PLAIN: "value", ...env }, run: 'echo "redacted"' }],
        extraGrants: granted ? [grant({ stepAnchor, secretName: "REPEATED_PRIVATE_SECRET" })] : [],
      });

      const result = await runGuard(root);

      const [grantedIngressCount, totalIngressCount] = ingressCoverage.split("/").map(Number);
      expect(result.exitCode).toBe(exitCode);
      expect(result.report).toEqual(
        baseFixtureReport({
          totalIngressCount,
          grantedIngressCount,
          grantCount: granted ? 4 : 3,
          ingressCoverage,
          scannedExecutableSurfaceCount: 3,
          violations: code ? [{ code, file: arbitraryWorkflowPath, jobId: "probe", stepAnchor }] : [],
        }),
      );
      expect(result.stdout).not.toContain("REPEATED_PRIVATE_SECRET");
    },
  );

  it("reports each reason a grant file is refused for", async () => {
    const root = await createFixture();
    const file = ".github/authority/unfamiliar-probe/probe.json";
    const grants = JSON.parse(await readFile(join(root, file), "utf8"));
    await writeJson(join(root, file), { ...grants, "step:2": { "bad-name": "alerting", SOME_SECRET: "unreviewed" } });

    const { exitCode, report } = await runGuard(root);

    expect(exitCode).toBe(1);
    expect(report.violations).toEqual(
      ["has an invalid secret name", "has an unknown purpose"].map((reason) => ({
        code: "authority-source-invalid",
        file,
        reason,
      })),
    );
  });

  it("keeps missing-descendant findings for every parent and producer context of shared executables", async () => {
    const root = await createFixture({
      additionalSteps: [
        { name: "First consumer", run: "node ./shared/entry.mjs" },
        { name: "Second consumer", run: "node ./shared/entry.mjs" },
        { name: "Repeated consumer", run: "node ./shared/entry.mjs && node ./shared/entry.mjs" },
        { name: "Producer reuse", run: "node ./scripts/terraform-state-database-urls.mjs" },
      ],
      files: {
        [canonicalActionPath]: producerActionSource,
        "scripts/terraform-state-database-urls.mjs": 'import "./absent-producer-helper.mjs";\n',
        "shared/entry.mjs":
          'import { helper } from "./middle.mjs";\nawait import("./absent-entry-helper.mjs");\nhelper();\n',
        "shared/middle.mjs": 'export { helper } from "./absent-middle-helper.mjs";\n',
        "shared/present-main.mjs": 'import "./absent-main-helper.mjs";\n',
        "node-actions/alpha/action.yml": nodeActionSource("../../shared/absent-main.mjs"),
        "node-actions/beta/action.yml": nodeActionSource("../../shared/absent-main.mjs"),
        "node-actions/delta/action.yml": nodeActionSource("../../shared/present-main.mjs"),
        "node-actions/gamma/action.yml": nodeActionSource("../../shared/present-main.mjs"),
      },
    });

    const result = await runGuard(root);

    const consumers = ["name:First consumer", "name:Repeated consumer", "name:Second consumer"];
    const missing = (file, jobId, stepAnchor) => ({ code: "referenced-executable-missing", file, jobId, stepAnchor });
    expect(result.exitCode).toBe(1);
    expect(result.report).toEqual(
      baseFixtureReport({
        actionManifestFileCount: 5,
        totalYamlFileCount: 6,
        scannedYamlFileCount: 6,
        yamlCoverage: "6/6",
        scannedExecutableSurfaceCount: 10,
        violations: [
          missing("node-actions/alpha/action.yml", "action", "action"),
          missing("node-actions/beta/action.yml", "action", "action"),
          missing("scripts/terraform-state-database-urls.mjs", "action", "step:1"),
          missing("scripts/terraform-state-database-urls.mjs", "probe", "name:Producer reuse"),
          ...consumers.map((stepAnchor) => missing("shared/entry.mjs", "probe", stepAnchor)),
          ...consumers.map((stepAnchor) => missing("shared/middle.mjs", "probe", stepAnchor)),
          missing("shared/present-main.mjs", "action", "action"),
        ],
      }),
    );
  });

  it("terminates on an import cycle and keeps each context's findings for every file in it", async () => {
    const root = await createFixture({
      additionalSteps: [
        { name: "Cycle entry", run: "node ./cycle/entry.mjs" },
        { name: "Cycle member", run: "node ./cycle/member.mjs" },
      ],
      files: {
        "cycle/entry.mjs": 'import { member } from "./member.mjs";\nexport const entry = () => member();\n',
        "cycle/member.mjs":
          'import { entry } from "./entry.mjs";\nimport "./absent-cycle-helper.mjs";\nexport const member = () => entry;\n',
      },
    });

    // A small heap bounds a non-terminating traversal to a failure instead of a multi-gigabyte run.
    const result = await runGuard(root, { heapLimitMegabytes: 64 });

    const missing = (stepAnchor) => ({
      code: "referenced-executable-missing",
      file: "cycle/member.mjs",
      jobId: "probe",
      stepAnchor,
    });
    expect(result.exitCode).toBe(1);
    expect(result.report).toEqual(
      baseFixtureReport({
        scannedExecutableSurfaceCount: 6,
        violations: [missing("name:Cycle entry"), missing("name:Cycle member")],
      }),
    );
  });
});

async function createFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "mpa-oracle-unfamiliar-"));
  if (options.registerForCleanup !== false) {
    fixtureRoots.push(root);
  }
  const baseSteps = [
    {
      uses: canonicalActionTarget,
      env: {
        AWS_ACCESS_KEY_ID: "${{ secrets.SPACES_ACCESS_ID }}",
        AWS_SECRET_ACCESS_KEY: "${{ secrets.SPACES_SECRET_KEY }}",
        DIGITALOCEAN_ACCESS_TOKEN: "${{ secrets.DIGITALOCEAN_ACCESS_TOKEN }}",
      },
      with: {
        environment: "staging",
        contexts: "catalog",
        "connection-mode": "pooled",
      },
    },
    { name: "Remove managed Postgres CA", if: "always()", run: 'rm -f -- "$PGSSLROOTCERT"' },
    ...(options.additionalSteps ?? []),
  ];
  const workflow = workflowSource(baseSteps, options.workflowEnv);
  const action =
    "name: Export managed Postgres authority\ninputs:\n  environment:\n    required: true\n  contexts:\n    required: false\n  connection-mode:\n    required: false\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo bounded\n";
  const baseGrants = rootSecretNames.map((secretName) =>
    grant({ stepAnchor: `uses:${canonicalActionTarget}`, secretName, purpose: "managed-postgres-boundary" }),
  );
  const packageJson = {
    name: "synthetic-authority-fixture",
    private: true,
    scripts: options.packageScripts ?? {},
  };
  const files = {
    [arbitraryWorkflowPath]: workflow,
    [canonicalActionPath]: action,
    "package.json": `${JSON.stringify(packageJson, null, 2)}\n`,
    ...(options.files ?? {}),
  };
  for (const [relativePath, contents] of Object.entries(files)) {
    await write(join(root, relativePath), contents);
  }
  const grantFiles = {};
  for (const record of [...baseGrants, ...(options.extraGrants ?? [])]) {
    const steps = (grantFiles[
      `.github/authority/${basename(record.file).replace(/\.ya?ml$/, "")}/${record.jobId}.json`
    ] ??= {});
    (steps[record.stepAnchor] ??= {})[record.secretName] = record.purpose;
  }
  for (const [path, steps] of Object.entries(grantFiles)) await writeJson(join(root, path), steps);
  await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: root });
  await execFileAsync("git", ["add", "--", ".github/authority"], { cwd: root });
  return root;
}

async function addSyntheticDiscoverySubtree(root, paddingFileCount) {
  const overflowingRoot = "oversized-action-subtree";
  const actionPaths = [
    `${overflowingRoot}/000-front/action.yml`,
    `${overflowingRoot}/200-interior/action.yml`,
    `${overflowingRoot}/400-tail/action.yml`,
    `${overflowingRoot}/400-tail/500-deeper/action.yml`,
    "zz-sibling-after/action.yml",
  ];
  const paddingPaths = Array.from({ length: paddingFileCount }, (_, index) => {
    const group = index < Math.ceil(paddingFileCount / 2) ? "100-padding" : "300-padding";
    return `${overflowingRoot}/${group}-${String(index).padStart(5, "0")}.pad`;
  });
  const rawPreFilterPaths = [...actionPaths, ...paddingPaths].sort((left, right) => left.localeCompare(right));
  const orderedActionPaths = rawPreFilterPaths.filter((path) => path.endsWith("/action.yml"));
  const interiorIndex = rawPreFilterPaths.indexOf(`${overflowingRoot}/200-interior/action.yml`);

  expect(rawPreFilterPaths[0]).toBe(`${overflowingRoot}/000-front/action.yml`);
  expect(rawPreFilterPaths.at(-1)).toBe("zz-sibling-after/action.yml");
  expect(rawPreFilterPaths[interiorIndex - 1]).toMatch(new RegExp(`^${overflowingRoot}/100-padding-[0-9]{5}\\.pad$`));
  expect(rawPreFilterPaths[interiorIndex + 1]).toMatch(new RegExp(`^${overflowingRoot}/300-padding-[0-9]{5}\\.pad$`));
  expect(orderedActionPaths).toContain(`${overflowingRoot}/400-tail/500-deeper/action.yml`);
  expect(rawPreFilterPaths.indexOf("zz-sibling-after/action.yml")).toBeGreaterThan(
    rawPreFilterPaths.lastIndexOf(`${overflowingRoot}/400-tail/500-deeper/action.yml`),
  );

  const source = `${JSON.stringify({
    name: "Synthetic authority probe",
    runs: { using: "composite", steps: [{ uses: "synthetic/authority-probe@v1" }] },
  })}\n`;
  const batchSize = 256;
  const files = [
    ...actionPaths.map((path) => ({ path, contents: source })),
    ...paddingPaths.map((path) => ({ path, contents: "x" })),
  ];
  for (let start = 0; start < files.length; start += batchSize) {
    await Promise.all(
      files.slice(start, start + batchSize).map(({ path, contents }) => write(join(root, path), contents)),
    );
  }
  return {
    actionPaths: orderedActionPaths,
    overflowingSubtreeFileCount:
      actionPaths.filter((path) => path.startsWith(`${overflowingRoot}/`)).length + paddingPaths.length,
  };
}

function expectExactSyntheticActionDiscovery(result, actionPaths) {
  const expectedViolations = actionPaths.map((file) => ({
    code: "uses-kind-unknown",
    file,
    jobId: "action",
    stepAnchor: "uses:synthetic/authority-probe@v1",
  }));
  const expectedActionManifestFileCount = actionPaths.length + 1;
  const expectedTotalYamlFileCount = actionPaths.length + 2;

  expect(result.exitCode).toBe(1);
  expect(result.report.violations).toEqual(expectedViolations);
  expect(result.report.workflowFileCount).toBe(1);
  expect(result.report.actionManifestFileCount).toBe(expectedActionManifestFileCount);
  expect(result.report.totalYamlFileCount).toBe(expectedTotalYamlFileCount);
  expect(result.report.scannedYamlFileCount).toBe(expectedTotalYamlFileCount);
  expect(result.report.yamlCoverage).toBe(`${expectedTotalYamlFileCount}/${expectedTotalYamlFileCount}`);
}

function workflowSource(steps, workflowEnv) {
  const serializedSteps = steps.map((step) => yamlStep(step)).join("");
  const env = workflowEnv ? `env:\n${yamlMap(workflowEnv, 2)}` : "";
  return `name: synthetic\non: workflow_dispatch\n${env}jobs:\n  probe:\n    runs-on: ubuntu-latest\n    steps:\n${serializedSteps}`;
}

function yamlStep(step) {
  let source = "      -";
  if (step.name) source += ` name: ${step.name}\n`;
  else source += "\n";
  if (step.uses) source += `        uses: ${step.uses}\n`;
  if (step.if) source += `        if: ${step.if}\n`;
  if (step.env) source += `        env:\n${yamlMap(step.env, 10)}`;
  if (step.with) source += `        with:\n${yamlMap(step.with, 10)}`;
  if (step.run) source += `        run: ${JSON.stringify(step.run)}\n`;
  return source;
}

function yamlMap(values, indentation) {
  const prefix = " ".repeat(indentation);
  return Object.entries(values)
    .map(([key, value]) => `${prefix}${key}: ${JSON.stringify(value)}\n`)
    .join("");
}

function grant(overrides = {}) {
  return {
    file: arbitraryWorkflowPath,
    jobId: "probe",
    stepAnchor: `uses:${canonicalActionTarget}`,
    secretName: "DIGITALOCEAN_ACCESS_TOKEN",
    purpose: "application-runtime",
    ...overrides,
  };
}

async function runGuard(root, options = {}) {
  const nodeArguments = [
    ...(options.stackSize ? [`--stack-size=${options.stackSize}`] : []),
    ...(options.heapLimitMegabytes ? [`--max-old-space-size=${options.heapLimitMegabytes}`] : []),
    ...(options.preload ? ["--require", options.preload] : []),
    guardEntrypoint,
    "--repository-root",
    root,
  ];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, nodeArguments, {
      cwd: repositoryRoot,
      encoding: "utf8",
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      maxBuffer: 10 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr, report: JSON.parse(stdout) };
  } catch (error) {
    return {
      exitCode: error.code,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
      report: JSON.parse(error.stdout ?? "{}"),
    };
  }
}

function baseFixtureReport(overrides = {}) {
  return {
    schemaVersion: 1,
    workflowFileCount: 1,
    actionManifestFileCount: 1,
    totalYamlFileCount: 2,
    scannedYamlFileCount: 2,
    yamlCoverage: "2/2",
    totalIngressCount: 3,
    grantedIngressCount: 3,
    grantCount: 3,
    ingressCoverage: "3/3",
    boundaryConsumerCount: 1,
    boundaryConsumers: [{ file: arbitraryWorkflowPath, jobId: "probe", stepAnchor: `uses:${canonicalActionTarget}` }],
    scannedExecutableSurfaceCount: 2,
    violations: [],
    ...overrides,
  };
}

function probeWorkflowSource() {
  return workflowSource([{ name: "Probe", uses: probeUses }]);
}

function probeActionSource() {
  return `${JSON.stringify({ name: "Synthetic authority probe", runs: { using: "composite", steps: [{ uses: probeUses }] } })}\n`;
}

function probeViolation(file, jobId) {
  return { code: "uses-kind-unknown", file, jobId, stepAnchor: `uses:${probeUses}` };
}

function unparsedWorkflow(file) {
  return { code: "authority-source-invalid", file, reason: "workflow cannot be parsed" };
}

function lifecycleViolation(code, file) {
  return { code, file, jobId: "probe", stepAnchor: "name:Lifecycle probe" };
}

async function restoreLifecycleProbe(probe) {
  await writeFile(probe, benignLifecycleSource, "utf8");
  await utimes(probe, pinnedLifecycleTime, pinnedLifecycleTime);
}

function nodeActionSource(main) {
  return `name: node action\nruns:\n  using: node20\n  main: ${main}\n`;
}

function codes(report) {
  return report.violations.map(({ code }) => code);
}

async function write(path, contents) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}

async function writeJson(path, value) {
  await write(path, `${JSON.stringify(value, null, 2)}\n`);
}
