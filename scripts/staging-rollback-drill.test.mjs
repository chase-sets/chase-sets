import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { admissionResources } from "./agent-grant-revocation-release.mjs";
import { buildPlatformHelmStagingValues, buildPlatformHelmValues } from "./render-platform-helm-values.mjs";
import { buildDrillRecord, selectRevisions, verifyManagedPostgresCa } from "./staging-rollback-drill.mjs";

const steps = parse(readFileSync(".github/workflows/platform-staging-rollback-drill.yml", "utf8")).jobs[
  "staging-rollback-drill"
].steps;
const env = {
  CHASE_SETS_HELM_RELEASE: "chase-sets-platform",
  CHASE_SETS_KUBERNETES_NAMESPACE: "chase-sets-platform",
  ROLLBACK_REVISION: "6",
};
const history = [
  { revision: 5, status: "superseded" },
  { revision: 6, status: "superseded" },
  { revision: 7, status: "deployed" },
  { revision: 8, status: "failed" },
];
const digests = { 5: "", 6: "6".repeat(64), 7: "7".repeat(64), 8: "8".repeat(64) };

// The values that staging really deploys, so a component the chart drops or adds changes these tests too.
function revisionValues(revision) {
  const base = buildPlatformHelmValues();
  const staging = buildPlatformHelmStagingValues();
  const names = new Set([...Object.keys(base.components), ...Object.keys(staging.components)]);
  const components = Object.fromEntries(
    [...names].map((name) => [name, { ...base.components[name], ...staging.components[name] }]),
  );
  return {
    global: { managedPostgresCaSha256: digests[revision], image: { digest: `sha256:${digests[revision]}` } },
    components,
  };
}

function workload(name, digest, kind = "Deployment") {
  return {
    kind,
    metadata: { name, labels: { "app.kubernetes.io/component": name } },
    spec: {
      template: {
        metadata: { annotations: { "chase-sets.com/managed-postgres-ca-sha256": digest } },
        spec: {
          containers: [
            {
              name,
              volumeMounts: [
                {
                  name: "managed-postgres-ca",
                  mountPath: "/var/run/secrets/chase-sets/managed-postgres",
                  readOnly: true,
                },
              ],
            },
          ],
          volumes: [
            {
              name: "managed-postgres-ca",
              secret: {
                secretName: "chase-sets-platform-runtime",
                items: [{ key: "managed-postgres-ca.crt", path: "ca.crt" }],
              },
            },
          ],
        },
      },
    },
  };
}

const servedBy = (digest) => [
  workload("platform-api", digest, "Rollout"),
  workload("platform-worker", digest),
  {
    kind: "Deployment",
    metadata: { name: "public-corten", labels: { "app.kubernetes.io/component": "public-corten" } },
  },
  workload("platform-bootstrap", "older", "Job"),
];

const cluster =
  (items, policy = "") =>
  (command, args) => {
    if (args[1] === "validatingadmissionpolicy") return policy;
    return JSON.stringify(command === "helm" ? revisionValues(args[args.indexOf("--revision") + 1]) : { items });
  };

describe("staging rollback drill revisions", () => {
  const select = (revision, entries = history) =>
    selectRevisions({ ...env, ROLLBACK_REVISION: revision }, entries, cluster([]));

  it("returns to the deployed revision, not to a later failed one", () => {
    expect(select("6")).toEqual({ original_revision: 7, target_revision: 6 });
  });

  it.each([
    ["4", history, "not present in Helm history"],
    ["7", history, "already the current staging revision"],
    ["5", history, "Helm revision 5 predates the managed Postgres CA mount floor"],
    ["8", history, "revision 8 is failed"],
    ["6", history.slice(0, 2), "no deployed Helm revision"],
    [
      "6",
      [
        { revision: 5, status: "deployed" },
        { revision: 6, status: "superseded" },
      ],
      "Helm revision 5 predates the managed Postgres CA mount floor",
    ],
  ])("refuses revision %s before anything changes (%#)", (revision, entries, message) => {
    expect(() => select(revision, entries)).toThrow(message);
  });

  it("refuses an image that the Agent Grant admission policy denies, in either direction", () => {
    const admitting = (...revisions) =>
      JSON.stringify(
        admissionResources({
          namespace: "chase-sets-platform",
          minimumCommit: "a".repeat(40),
          imageDigests: revisions.map((revision) => `sha256:${digests[revision]}`),
          frozen: false,
        })[0],
      );
    const selectUnder = (policy) => selectRevisions(env, history, cluster([], policy));
    expect(selectUnder(admitting(6, 7))).toEqual({ original_revision: 7, target_revision: 6 });
    expect(() => selectUnder(admitting(7))).toThrow("revocation_rollback_floor: Helm revision 6");
    expect(() => selectUnder(admitting(6))).toThrow("revocation_rollback_floor: Helm revision 7");
    expect(() =>
      selectRevisions(env, history, (command, args) => {
        if (args[1] === "validatingadmissionpolicy") throw new Error("kubectl failed");
        return cluster([])(command, args);
      }),
    ).toThrow("kubectl failed");
  });
});

describe("staging rollback drill CA check", () => {
  const verify = (items) => verifyManagedPostgresCa(env, "6", cluster(items));

  it("checks every long-running workload that the revision gives the CA", () => {
    expect(verify(servedBy(digests[6]))).toEqual({
      revision: 6,
      components: ["platform-api", "platform-worker"],
      digest: digests[6],
      secret: "chase-sets-platform-runtime",
      key: "managed-postgres-ca.crt",
      path: "ca.crt",
      mountPath: "/var/run/secrets/chase-sets/managed-postgres",
      readOnly: true,
    });
  });

  it("refuses a workload that is missing or still on another revision", () => {
    expect(() => verify(servedBy(digests[6]).slice(1))).toThrow("Expected one platform-api workload, found 0.");
    expect(() => verify([servedBy(digests[6])[0], workload("platform-worker", digests[7])])).toThrow(
      "The managed Postgres CA of platform-worker differs from Helm revision 6: digest.",
    );
  });

  it("leaves out a component that the revision disables, but refuses to check none", () => {
    const values = revisionValues(6);
    const verifyValues = () =>
      verifyManagedPostgresCa(env, "6", (command, args) =>
        command === "helm" ? JSON.stringify(values) : cluster(servedBy(digests[6]))(command, args),
      );
    values.components["platform-worker"].enabled = false;
    expect(verifyValues().components).toEqual(["platform-api"]);
    values.components["platform-api"].enabled = false;
    expect(verifyValues).toThrow("Helm revision 6 has no workload that mounts the managed Postgres CA.");
  });

  it.each([
    ["secret, key, path", (pod) => (pod.volumes = [])],
    ["key", (pod) => (pod.volumes[0].secret.items[0].key = "other.crt")],
    ["mountPath, readOnly", (pod) => (pod.containers[0].volumeMounts = [])],
    ["readOnly", (pod) => (pod.containers[0].volumeMounts[0].readOnly = false)],
  ])("names a wrong %s", (fields, change) => {
    const items = servedBy(digests[6]);
    change(items[0].spec.template.spec);
    expect(() => verify(items)).toThrow(`platform-api differs from Helm revision 6: ${fields}.`);
  });
});

describe("staging rollback drill record", () => {
  const outcomes = [
    "ROLLBACK_OUTCOME",
    "ROLLBACK_SMOKE_OUTCOME",
    "ROLLBACK_CA_OUTCOME",
    "ROLL_FORWARD_OUTCOME",
    "ROLL_FORWARD_SMOKE_OUTCOME",
    "RESTORED_CA_OUTCOME",
  ];
  const passed = Object.fromEntries(outcomes.map((name) => [name, "success"]));
  const record = (overrides) => buildDrillRecord({ ...env, ...passed, ...overrides }, (name) => name, "now");

  it("succeeds only when all six phases did, and keeps their evidence", () => {
    const { result, errors, phases } = record({});
    expect({ result, errors }).toEqual({ result: "success", errors: [] });
    expect(Object.fromEntries(Object.entries(phases).map(([name, { evidence }]) => [name, evidence]))).toEqual({
      rollback: "rollback.json",
      rollbackSmoke: null,
      rollbackManagedPostgresCa: "rollback-managed-postgres-ca.json",
      rollForward: "roll-forward.json",
      rollForwardSmoke: null,
      restoredManagedPostgresCa: "restored-managed-postgres-ca.json",
    });
  });

  it.each(outcomes)("fails when %s is not a success", (name) => {
    for (const [outcome, status] of [
      ["failure", "failure"],
      ["cancelled", "failure"],
      ["", "failure"],
      ["skipped", "skipped"],
    ]) {
      const { result, errors } = record({ [name]: outcome });
      expect(result).toBe("failure");
      expect(errors).toEqual([expect.stringMatching(new RegExp(`: ${status}$`))]);
    }
  });

  it("gets each outcome from the step it names", () => {
    const step = steps.find(({ run }) => run?.endsWith("staging-rollback-drill.mjs record"));
    const phaseSteps = outcomes.map((name) => /^\$\{\{ steps\.(\w+)\.outcome \}\}$/.exec(step.env[name])?.[1]);
    expect(phaseSteps.map((id) => steps.find((candidate) => candidate.id === id)?.name)).toEqual([
      "Roll back staging DOKS Helm release",
      "Smoke rollback revision",
      "Verify rollback managed Postgres CA distribution",
      "Roll forward staging DOKS Helm release",
      "Smoke restored revision",
      "Verify restored managed Postgres CA distribution",
    ]);
    expect(step.if).toBe("always()");
    expect(steps.indexOf(step)).toBeGreaterThan(
      Math.max(...phaseSteps.map((id) => steps.findIndex((s) => s.id === id))),
    );
  });
});

it("rolls staging forward after any attempted rollback, and lets no phase or the record fail quietly", () => {
  const conditions = Object.fromEntries(steps.filter(({ id }) => id).map((step) => [step.id, step.if]));
  expect(conditions).toMatchObject({
    rollback: "steps.helm_revisions.outputs.original_revision != ''",
    rollback_smoke: "steps.rollback.outputs.completed == 'true'",
    rollback_ca: "steps.rollback_smoke.outcome == 'success'",
    roll_forward: "always() && steps.rollback.outputs.attempted == 'true'",
    roll_forward_smoke: "always() && steps.roll_forward.outputs.completed == 'true'",
    restored_ca: "always() && steps.roll_forward_smoke.outcome == 'success'",
  });
  expect(steps.filter((step) => "continue-on-error" in step)).toEqual([]);
});

// Runs the workflow's own steps against stand-ins for helm and kubectl.
describe.skipIf(process.platform === "win32")("staging rollback drill steps", () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "staging-rollback-drill-"));
    symlinkSync(resolve("scripts"), join(root, "scripts"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "history"), JSON.stringify(history));
    for (const revision of [6, 7])
      writeFileSync(join(root, `values-${revision}`), JSON.stringify(revisionValues(revision)));
    writeFileSync(
      join(root, "bin/helm"),
      `#!/bin/sh\nif [ "$1" = history ]; then cat "${root}/history"; else cat "${root}/values-$7"; fi\n`,
      { mode: 0o755 },
    );
    // There is no admission policy until the file says so.
    writeFileSync(join(root, "policy"), "");
    writeFileSync(
      join(root, "bin/kubectl"),
      `#!/bin/sh\nif [ "$2" = validatingadmissionpolicy ]; then cat "${root}/policy"; else cat "${root}/workloads"; fi\n`,
      { mode: 0o755 },
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function runStep(name, stepEnv = {}) {
    const run = steps
      .find((step) => step.name === name)
      .run.replace("${{ steps.helm_revisions.outputs.original_revision }}", "7");
    return spawnSync("bash", ["-e", "-c", run], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        ...stepEnv,
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        GITHUB_OUTPUT: join(root, "output"),
      },
    });
  }
  const evidence = (name) => JSON.parse(readFileSync(join(root, "artifacts/staging-rollback-drill", name), "utf8"));

  it("records a whole drill, and fails the job when a phase failed", () => {
    expect(runStep("Capture and validate Helm revisions")).toMatchObject({ status: 0, stderr: "" });
    expect(readFileSync(join(root, "output"), "utf8")).toBe("original_revision=7\ntarget_revision=6\n");
    expect(evidence("pre-drill-helm-history.json")).toEqual(history);

    writeFileSync(join(root, "workloads"), JSON.stringify({ items: servedBy(digests[6]) }));
    expect(runStep("Verify rollback managed Postgres CA distribution")).toMatchObject({ status: 0, stderr: "" });
    const tooEarly = runStep("Verify restored managed Postgres CA distribution");
    expect(tooEarly).toMatchObject({ status: 1 });
    expect(tooEarly.stderr).toBe("The managed Postgres CA of platform-api differs from Helm revision 7: digest.\n");
    writeFileSync(join(root, "workloads"), JSON.stringify({ items: servedBy(digests[7]) }));
    expect(runStep("Verify restored managed Postgres CA distribution")).toMatchObject({ status: 0, stderr: "" });

    const outcomes = Object.fromEntries(
      Object.keys(steps.find((step) => step.name === "Record the staging rollback drill").env).map((name) => [
        name,
        name.endsWith("_OUTCOME") ? "success" : name === "ORIGINAL_REVISION" ? "7" : "6",
      ]),
    );
    expect(runStep("Record the staging rollback drill", outcomes)).toMatchObject({ status: 0, stderr: "" });
    expect(evidence("staging-rollback-drill.json")).toMatchObject({
      originalRevision: "7",
      targetRevision: "6",
      result: "success",
      phases: {
        rollbackManagedPostgresCa: { evidence: { revision: 6 } },
        restoredManagedPostgresCa: { evidence: { revision: 7 } },
      },
    });

    const failed = runStep("Record the staging rollback drill", { ...outcomes, RESTORED_CA_OUTCOME: "failure" });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe("Staging DOKS rollback drill result: failure; restoredManagedPostgresCa: failure\n");
    expect(evidence("staging-rollback-drill.json").result).toBe("failure");
  });

  it("stops before the rollback when a revision is refused", () => {
    writeFileSync(join(root, "policy"), "{}");
    const denied = runStep("Capture and validate Helm revisions");
    expect(denied).toMatchObject({ status: 1, stderr: expect.stringContaining("revocation_floor_invalid") });
    expect(existsSync(join(root, "output"))).toBe(false);

    writeFileSync(join(root, "policy"), "");
    writeFileSync(join(root, "history"), JSON.stringify(history.slice(0, 2)));
    expect(runStep("Capture and validate Helm revisions").status).toBe(1);
    expect(existsSync(join(root, "output"))).toBe(false);
  });
});
